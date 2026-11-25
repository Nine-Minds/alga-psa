import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';

let currentLocale = 'en';
const localesRoot = path.resolve(__dirname, '../../../../public/locales');
const locales = readdirSync(localesRoot).filter(locale =>
  readdirSync(path.join(localesRoot, locale)).includes('features'));
const ticketMessages = (locale: string) => JSON.parse(readFileSync(path.join(localesRoot, locale, 'features/tickets.json'), 'utf8'));

// Real REST/cached updates, team core, resource reassignment and bundle engine.
// Persistence is doubled, including the immediate composite resource FK; this
// suite does not claim PostgreSQL or browser coverage.
const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  writes: [] as Array<{ table: string; ids: string[]; data: any }>,
  hooks: [] as Array<() => Promise<unknown>>,
  events: [] as any[],
}));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenant = id(1), master = id(2), child = id(3), team = id(4), lead = id(5);
const principal = id(6), childPrincipal = id(7), support = id(8), member = id(9);
const actor = id(10), openStatus = id(11), closedStatus = id(12), board = id(13);
const user = { user_id: actor, tenant, user_type: 'internal', first_name: 'Test', last_name: 'Agent', seat_reader: false };

function trx(expression: string): any {
  const table = expression.split(' ')[0];
  const source = state.rows[table] ??= [];
  let selected = source;
  const column = (key: string) => key.split('.').pop()!;
  const columns: string[] = [];
  const project = (row: any) => columns.length && !columns.some(key => column(key) === '*')
    ? Object.fromEntries(columns.map(key => [column(key), row[column(key)]]))
    : { ...row };
  const query: any = {
    where(criteria: any, value?: any) {
      const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
      selected = selected.filter(row => entries.every(([key, val]) => row[column(String(key))] === val));
      return query;
    },
    andWhere: (key: string, value: any) => query.where(key, value),
    whereIn(key: string, values: any[]) { selected = selected.filter(row => values.includes(row[column(key)])); return query; },
    whereNull(key: string) { selected = selected.filter(row => row[column(key)] == null); return query; },
    select(...keys: Array<string | string[]>) { columns.push(...keys.flat()); return query; },
    forUpdate: () => query,
    forShare: () => query,
    whereNot(key: string, value: any) { selected = selected.filter(row => row[column(key)] !== value); return query; },
    del: () => query.delete(),
    first: async () => selected[0] && project(selected[0]),
    insert(data: any) {
      const rows = (Array.isArray(data) ? data : [data]).map(row => ({ ...row }));
      if (table === 'ticket_resources') {
        for (const row of rows) {
          expect(row.assigned_to).toBeTruthy();
          expect(row.assigned_to).not.toBe(row.additional_user_id);
          expect(state.rows.tickets.find(ticket => ticket.ticket_id === row.ticket_id)?.assigned_to).toBe(row.assigned_to);
        }
      }
      state.writes.push({ table, ids: [], data });
      source.push(...rows);
      selected = rows;
      return query;
    },
    update(data: any) {
      if (table === 'tickets' && data.assigned_to !== undefined) {
        for (const ticket of selected) {
          if (ticket.assigned_to !== data.assigned_to && state.rows.ticket_resources.some(resource =>
            resource.ticket_id === ticket.ticket_id && resource.assigned_to === ticket.assigned_to)) {
            throw new Error('ticket_resources composite foreign key violation');
          }
        }
      }
      state.writes.push({ table, ids: selected.map(row => row.ticket_id), data });
      selected.forEach(row => Object.assign(row, data));
      return query;
    },
    delete() {
      state.writes.push({ table, ids: selected.map(row => row.ticket_id), data: 'delete' });
      state.rows[table] = source.filter(row => !selected.includes(row));
      return query;
    },
    returning: async () => selected.map(row => ({ ...row })),
    then: (resolve: any, reject: any) => Promise.resolve(selected.map(project)).then(resolve, reject),
  };
  return query;
}
trx.fn = { now: () => new Date() };
trx.raw = vi.fn(() => null);

async function transaction(_db: unknown, callback: (conn: any) => Promise<unknown>) {
  const before = structuredClone(state.rows);
  try {
    const result = await callback(trx);
    for (const hook of state.hooks.splice(0)) await hook();
    return result;
  } catch (error) {
    state.rows = before;
    state.hooks = [];
    throw error;
  }
}

vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  tenantDb: (conn: any) => ({ table: conn, tenantJoin: (query: any) => query }),
  withTransaction: transaction,
  registerAfterCommit: (_trx: unknown, hook: () => Promise<unknown>) => state.hooks.push(hook),
  recordTicketAssigneeChange: vi.fn(),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
}));
// The real resource reassignment helper imports the facade directly.
vi.mock('../../../../../packages/db/src/lib/tenantDb', () => ({
  tenantDb: (conn: any) => ({ table: conn }),
}));
vi.mock('@alga-psa/core/capability', () => ({ isCapabilityServed: async () => true }));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, withOptionalAuth: (fn: any) => fn }));
vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', () => ({ authorizeTicketRecordAccess: vi.fn() }));
vi.mock('@alga-psa/tickets/lib/ticketCreateAuthorization', () => ({ assertTicketUpdateAllowed: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: { validateStatusBelongsToBoard: async () => ({ valid: true }) },
}));
vi.mock('@alga-psa/tickets/lib/validateTicketClosure', () => ({ enforceTicketCloseRules: vi.fn() }));
vi.mock('@alga-psa/shared/lib/ticketActivity', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>(),
  buildCuratedTicketDiffWithLabels: async () => ({}), writeTicketActivity: vi.fn(),
}));
vi.mock('@alga-psa/shared/services/tickets/ticketSlaStageEvents', () => ({
  buildTicketResolutionSlaStageCompletionEvent: () => null,
}));
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: async (event: any) => { state.events.push(event); },
}));
vi.mock('@alga-psa/tickets/lib/liveUpdates', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/tickets/lib/liveUpdates')>(),
  publishTicketUpdate: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const i18n = createInstance();
    await i18n.init({ lng: currentLocale, fallbackLng: false, resources: {
      [currentLocale]: { 'features/tickets': ticketMessages(currentLocale) },
    } });
    return { t: i18n.getFixedT(currentLocale, namespace) };
  },
}));

import { removeTeamFromTicketCore } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { TicketService } from '../../../lib/api/services/TicketService';
import { updateTicketInTransaction } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { releaseSeatTicketOnMove as releaseSeatTicketOnMoveCore } from '../../../../../packages/db/src/lib/seatTicketWork';
import { recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { publishTicketUpdate } from '@alga-psa/tickets/lib/liveUpdates';
import { ticketActionErrorFrom } from '@alga-psa/tickets/actions/ticketActionErrors';
import { localizeActionError } from '../../../../../packages/auth/src/lib/localizeActionError';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(releaseSeatTicketOnMove).mockImplementation(async () => ({ assigneeCleared: false }));
  vi.mocked(assertHumanWorkAssignee).mockReset();
  state.hooks = []; state.events = []; state.writes = [];
  const ticket = { tenant, title: 'Bundle ticket', status_id: openStatus, is_closed: false, board_id: board,
    priority_id: id(14), client_id: id(15), assigned_team_id: null, entered_at: '2026-01-01T00:00:00Z', attributes: {} };
  state.rows = {
    tickets: [
      { ...ticket, ticket_id: master, master_ticket_id: null, assigned_to: principal },
      { ...ticket, ticket_id: child, master_ticket_id: master, assigned_to: childPrincipal },
    ],
    teams: [{ team_id: team, manager_id: lead }],
    team_members: [lead, member].map(user_id => ({ team_id: team, user_id, is_inactive: false })),
    ticket_resources: [{ tenant, ticket_id: child, assigned_to: childPrincipal, additional_user_id: support,
      role: 'support', assigned_at: '2026-01-01T00:00:00Z' }],
    ticket_bundle_settings: [{ master_ticket_id: master, mode: 'sync_updates' }],
    statuses: [{ status_id: openStatus, is_closed: false }, { status_id: closedStatus, is_closed: true }],
    users: [user],
  };
});

it.each(locales)('localizes the cached propagation refusal in %s', async locale => {
  currentLocale = locale;
  state.rows.tickets[1].assigned_team_id = team;
  const before = structuredClone(state.rows);
  const error = await update('cached', { assigned_to: null }).catch(error => error);
  const expected = ticketMessages(locale).errors.action.bundleTeamAssigneeRequired;
  expect(expected).toBeTruthy();
  if (locale !== 'en') expect(expected).not.toBe(ticketMessages('en').errors.action.bundleTeamAssigneeRequired);
  expect(await localizeActionError(ticketActionErrorFrom(error))).toEqual({
    messageKey: 'features/tickets:errors.action.bundleTeamAssigneeRequired',
    actionError: expected,
  });
  expect(state.rows).toEqual(before);
  expect(state.events).toEqual([]);
  expect(publishTicketUpdate).not.toHaveBeenCalled();
});

async function update(surface: string, patch: Record<string, any>, propagateToChildren?: boolean) {
  if (surface === 'REST') {
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: trx });
    return service.update(master, { ...patch, ...(propagateToChildren === undefined ? {} : { propagateToChildren }) }, { tenant, userId: actor } as any);
  }
  return transaction(trx, conn => updateTicketInTransaction(conn, user as any, tenant, master, patch, { propagateToChildren }));
}

describe.each(['REST', 'cached'])('%s team updates through real bundle propagation', surface => {
  it('preserves support resources through principal restoration and remove_all', async () => {
    state.rows.ticket_bundle_settings = [];
    await update(surface, { assigned_team_id: team });
    state.rows.ticket_resources.find(row => row.ticket_id === master && row.additional_user_id === member).role = 'support';
    state.rows.ticket_resources.push({ tenant, ticket_id: master, assigned_to: principal, additional_user_id: support, role: 'support' });
    state.events = [];
    await update(surface, { assigned_to: null });
    const resources = () => state.rows.ticket_resources.filter(row => row.ticket_id === master);
    expect(resources()).toHaveLength(2);
    expect(resources()).toEqual(expect.arrayContaining([member, support].map(additional_user_id =>
      expect.objectContaining({ additional_user_id, assigned_to: lead, role: 'support' }))));
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED' && event.payload.ticketId === master)).toHaveLength(1);
    await removeTeamFromTicketCore(trx as any, tenant, actor, master, { mode: 'remove_all' });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: null });
    expect(resources()).toHaveLength(2);
    expect(resources().every(row => row.role === 'support' && row.assigned_to === lead)).toBe(true);
  });

  it.each(['board', 'client'])('restores a retained team principal after a %s-only move releases a seat technician', async placement => {
    state.rows.tickets[0].assigned_team_id = team;
    state.rows.boards = [{ board_id: id(81), is_inactive: false }];
    state.rows.ticket_resources.push({ tenant, ticket_id: master, assigned_to: principal, additional_user_id: member, role: 'team_member' });
    state.rows.co_managed_seat_assignments = [{ user_id: principal, arrangement_id: id(80), state: 'active' }];
    vi.mocked(releaseSeatTicketOnMove).mockImplementation(releaseSeatTicketOnMoveCore);
    await update(surface, placement === 'board' ? { board_id: id(81), status_id: openStatus } : { client_id: id(82) });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: team });
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === master)).toEqual([
      expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'team_member' }),
    ]);
    const assigned = state.events.filter(event => event.eventType === 'TICKET_ASSIGNED' && event.payload.ticketId === master);
    expect(assigned).toHaveLength(1);
    expect(assigned[0].payload).toMatchObject({ userId: lead });
  });

  it.each([
    ['open', false], ['open', true], ['closed', true], ['close', false], ['close', true], ['reopen', true],
  ] as const)('refuses clearing a team-owned child principal (%s, resources: %s)', async (mode, withResources) => {
    state.rows.tickets[1].assigned_team_id = team;
    if (!withResources) state.rows.ticket_resources = [];
    else state.rows.ticket_resources.push({ tenant, ticket_id: child, assigned_to: childPrincipal,
      additional_user_id: member, role: 'team_member', assigned_at: '2026-01-02T00:00:00Z' });
    if (mode === 'closed' || mode === 'reopen') {
      Object.assign(state.rows.tickets[1], { status_id: closedStatus, is_closed: true });
    }
    if (mode === 'reopen') {
      Object.assign(state.rows.tickets[0], { status_id: closedStatus, is_closed: true });
      state.rows.tickets[1].propagation_id = id(17);
    }
    // A preceding unteamed child must not lose resources before the refusal.
    state.rows.tickets.splice(1, 0, { ...state.rows.tickets[1], ticket_id: id(16), assigned_team_id: null });
    state.rows.ticket_resources.push({ tenant, ticket_id: id(16), assigned_to: childPrincipal,
      additional_user_id: support, role: 'support' });
    const before = structuredClone(state.rows);
    const boundary = mode === 'close' || mode === 'reopen';
    const error = await update(surface, { assigned_to: null,
      ...(boundary ? { status_id: mode === 'close' ? closedStatus : openStatus } : {}),
    }, boundary ? true : undefined).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Cannot clear the assignee because an affected bundled ticket has a team. Select an assignee instead.');
    if (surface === 'REST') expect(error.statusCode).toBe(400);
    else expect(ticketActionErrorFrom(error)).toMatchObject({
      messageKey: 'features/tickets:errors.action.bundleTeamAssigneeRequired',
    });
    expect(state.rows).toEqual(before);
    expect(state.writes.filter(write => write.table === 'ticket_resources')).toEqual([]);
    expect(state.events).toEqual([]);
    expect(publishTicketUpdate).not.toHaveBeenCalled();
    expect(state.hooks).toEqual([]);
  });

  it('still clears principals on children without teams', async () => {
    await update(surface, { assigned_to: null });
    expect(state.rows.tickets.every(ticket => ticket.assigned_to === null)).toBe(true);
    expect(state.rows.ticket_resources).toEqual([]);
  });

  it.each([false, true])('leaves an unaffected team-owned child staffed on master close (propagate: %s)', async propagate => {
    state.rows.tickets[1].assigned_team_id = team;
    if (propagate) Object.assign(state.rows.tickets[1], { status_id: closedStatus, is_closed: true });
    const previousChild = structuredClone(state.rows.tickets[1]);
    const previousResources = structuredClone(state.rows.ticket_resources);
    await update(surface, { assigned_to: null, status_id: closedStatus }, propagate);
    expect(state.rows.tickets[0].assigned_to).toBeNull();
    expect(state.rows.tickets[1]).toEqual(previousChild);
    expect(state.rows.ticket_resources).toEqual(previousResources);
  });

  it.each([false, true])('keeps a different child principal on team assignment (resources: %s)', async withResources => {
    if (!withResources) state.rows.ticket_resources = [];
    const previousChild = structuredClone(state.rows.tickets[1]);
    const previousResources = structuredClone(state.rows.ticket_resources);
    await update(surface, { assigned_team_id: team });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: principal, assigned_team_id: team });
    expect(state.rows.tickets[1]).toEqual(previousChild);
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === child)).toEqual(previousResources);
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === master).map(row => row.additional_user_id).sort()).toEqual([lead, member].sort());
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);
    expect(state.events.find(event => event.eventType === 'TICKET_ASSIGNED').payload).toMatchObject({ userId: principal, assignedTeamId: team });
    expect(vi.mocked(publishTicketUpdate).mock.calls.filter(([event]) => event.ticketId === child)).toHaveLength(0);
  });

  it('clears only the master team without touching the child or its resources', async () => {
    state.rows.tickets[0].assigned_team_id = team;
    const previousChild = structuredClone(state.rows.tickets[1]);
    const previousResources = structuredClone(state.rows.ticket_resources);
    await update(surface, { assigned_team_id: null });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: principal, assigned_team_id: null });
    expect(state.rows.tickets[1]).toEqual(previousChild);
    expect(state.rows.ticket_resources).toEqual(previousResources);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  });

  it.each([false, true])('re-keys child resources when the core assigns the master lead (close: %s)', async close => {
    state.rows.tickets[0].assigned_to = null;
    const closedChild = { ...state.rows.tickets[1], ticket_id: id(16), status_id: closedStatus, is_closed: true };
    state.rows.tickets.push(closedChild);
    const closedResource = { ...state.rows.ticket_resources[0], ticket_id: closedChild.ticket_id };
    state.rows.ticket_resources.push(closedResource);
    const previousClosedChild = structuredClone(closedChild);
    // Promoting a resource to principal must absorb that resource, retaining
    // the other support agent with its original role and assignment date.
    state.rows.ticket_resources.push({ tenant, ticket_id: child, assigned_to: childPrincipal,
      additional_user_id: lead, role: 'support' });
    await update(surface, { assigned_team_id: team, ...(close ? { status_id: closedStatus } : {}) }, close ? true : undefined);
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: team });
    expect(state.rows.tickets[1]).toMatchObject({ assigned_to: lead, is_closed: close });
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === child)).toEqual([{
      tenant, ticket_id: child, assigned_to: lead, additional_user_id: support,
      role: 'support', assigned_at: '2026-01-01T00:00:00Z',
    }]);
    if (close) {
      // Independently closed children are outside the boundary's affected set.
      expect(closedChild).toEqual(previousClosedChild);
      expect(state.rows.ticket_resources.filter(row => row.ticket_id === closedChild.ticket_id)).toEqual([closedResource]);
    } else {
      // A non-boundary assignment also re-keys closed children without reopening them.
      expect(closedChild).toMatchObject({ assigned_to: lead, status_id: closedStatus, is_closed: true });
      expect(state.rows.ticket_resources.filter(row => row.ticket_id === closedChild.ticket_id)).toEqual([{ ...closedResource, assigned_to: lead }]);
    }
    expect(vi.mocked(recordTicketAssigneeChange).mock.calls.map(call => call[2]).sort()).toEqual([master, child, ...(!close ? [closedChild.ticket_id] : [])].sort());
    expect(vi.mocked(publishTicketUpdate).mock.calls.filter(([event]) => event.ticketId === child)).toHaveLength(1);
    if (!close) {
      expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED' && event.payload.ticketId === master)).toHaveLength(1);
      expect(state.events.find(event => event.eventType === 'TICKET_ASSIGNED' && event.payload.ticketId === master).payload).toMatchObject({ userId: lead, assignedTeamId: team });
    }
  });

  it('retains explicit principal propagation even when the master principal is unchanged', async () => {
    await update(surface, { assigned_to: principal, assigned_team_id: team });
    expect(state.rows.tickets[1].assigned_to).toBe(principal);
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === child)).toEqual([{
      tenant, ticket_id: child, assigned_to: principal, additional_user_id: support,
      role: 'support', assigned_at: '2026-01-01T00:00:00Z',
    }]);
    expect(vi.mocked(recordTicketAssigneeChange).mock.calls.map(call => call[2])).toEqual([child]);
  });

  it('leaves resources alone for a child already assigned to the implicit lead', async () => {
    state.rows.tickets[0].assigned_to = null;
    state.rows.tickets[1].assigned_to = lead;
    state.rows.ticket_resources[0].assigned_to = lead;
    const previousResources = structuredClone(state.rows.ticket_resources);
    await update(surface, { assigned_team_id: team });
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === child)).toEqual(previousResources);
    expect(state.writes.filter(write => write.table === 'ticket_resources' && write.ids.includes(child))).toEqual([]);
    expect(vi.mocked(recordTicketAssigneeChange).mock.calls.map(call => call[2])).toEqual([master]);
    expect(vi.mocked(publishTicketUpdate).mock.calls.filter(([event]) => event.ticketId === child)).toHaveLength(0);
  });

  it('rolls back the master team when the propagated lead is invalid for a child', async () => {
    state.rows.tickets[0].assigned_to = null;
    const before = structuredClone(state.rows);
    vi.mocked(assertHumanWorkAssignee).mockImplementation(async (_trx, _tenant, _users, targets) => {
      if (Array.isArray(targets) && targets.some(target => target.kind === 'ticket' && target.ticketId === child)) {
        throw new Error('Lead is outside child seat coverage');
      }
    });
    await expect(update(surface, { assigned_team_id: team })).rejects.toThrow('Lead is outside child seat coverage');
    expect(state.rows).toEqual(before);
    expect(state.events).toEqual([]);
    expect(publishTicketUpdate).not.toHaveBeenCalled();
  });
});
