import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInstance } from 'i18next';

let currentLocale = 'en';
const localesRoot = path.resolve(__dirname, '../../../../public/locales');
const ticketMessages = (locale: string) => JSON.parse(readFileSync(path.join(localesRoot, locale, 'features/tickets.json'), 'utf8'));

// Real REST/cached updates, team core, resource reassignment and bundle engine.
// Persistence is doubled, including the immediate composite resource FK; this
// suite does not claim PostgreSQL or browser coverage.
const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  writes: [] as Array<{ table: string; ids: string[]; data: any }>,
  hooks: [] as Array<() => Promise<unknown>>,
  events: [] as any[],
  lockedTicketReads: [] as string[],
  lockedTicketBatches: [] as Array<{ expression: string; targets: string[]; orderBy: string | undefined; ids: string[] }>,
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
  let locked = false;
  let lockTargets: string[] = [];
  let orderBy: string | undefined;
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
    forUpdate: (...targets: string[]) => { locked = true; lockTargets = targets; return query; },
    orderBy(key: string) {
      orderBy = key;
      selected = [...selected].sort((a, b) => String(a[column(key)]).localeCompare(String(b[column(key)])));
      return query;
    },
    forShare: () => query,
    whereNot(key: string, value: any) { selected = selected.filter(row => row[column(key)] !== value); return query; },
    del: () => query.delete(),
    first: async () => {
      if (table === 'tickets' && locked && selected[0]) state.lockedTicketReads.push(selected[0].ticket_id);
      return selected[0] && project(selected[0]);
    },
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
    then: (resolve: any, reject: any) => {
      if (table === 'tickets' && locked) state.lockedTicketBatches.push({
        expression, targets: lockTargets, orderBy, ids: selected.map(row => row.ticket_id),
      });
      return Promise.resolve(selected.map(project)).then(resolve, reject);
    },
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
vi.mock('@alga-psa/core/capability', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/core/capability')>(),
  isCapabilityServed: async () => true,
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, withOptionalAuth: (fn: any) => fn }));
vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(), assertTicketDestinationAllowed: async () => ({}),
}));
vi.mock('@alga-psa/tickets/lib/ticketCreateAuthorization', () => ({ assertTicketUpdateAllowed: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: { validateStatusBelongsToBoard: async () => ({ valid: true }) },
}));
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

import { TicketService } from '../../../lib/api/services/TicketService';
import { updateTicketInTransaction } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { previewBundleStatusPropagation } from '@alga-psa/tickets/actions/ticketBundleUtils';
import { assertHumanWorkAssignee } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import { releaseSeatTicketOnMove as releaseSeatTicketOnMoveCore } from '../../../../../packages/db/src/lib/seatTicketWork';
import { recordTicketAssigneeChange, releaseSeatTicketOnMove } from '@alga-psa/db';
import { publishTicketUpdate } from '@alga-psa/tickets/lib/liveUpdates';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(releaseSeatTicketOnMove).mockImplementation(async () => ({ assigneeCleared: false }));
  vi.mocked(assertHumanWorkAssignee).mockReset();
  state.hooks = []; state.events = []; state.writes = [];
  state.lockedTicketReads = [];
  state.lockedTicketBatches = [];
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

async function update(surface: string, patch: Record<string, any>, propagateToChildren?: boolean,
  suppression: { suppressContactNotifications?: boolean; suppressInternalNotifications?: boolean } = {}) {
  if (surface === 'REST') {
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: trx });
    return service.update(master, { ...patch, ...suppression, ...(propagateToChildren === undefined ? {} : { propagateToChildren }) }, { tenant, userId: actor } as any);
  }
  return transaction(trx, conn => updateTicketInTransaction(conn, user as any, tenant, master, patch, { propagateToChildren, ...suppression }));
}

describe.each(['REST', 'cached'])('%s bundle status suppression', surface => {
  describe.each(['open', 'close', 'reopen'])('%s transition', transition => {
    it.each([[false, false], [true, false], [true, true]])('carries customer=%s and internal=%s suppression to child events', async (suppressContactNotifications, suppressInternalNotifications) => {
      const waitingStatus = id(80);
      state.rows.statuses.push({ status_id: waitingStatus, is_closed: false });
      if (transition === 'reopen') {
        state.rows.tickets.forEach(row => Object.assign(row, { status_id: closedStatus, is_closed: true }));
        // This query double projects joined columns from the ticket row.
        state.rows.tickets[1].propagation_id = id(81);
        state.rows.ticket_bundle_status_propagations = [{
          tenant, propagation_id: id(81), master_ticket_id: master, child_ticket_id: child,
          action: 'close', child_previous_status_id: openStatus, reverted_at: null,
        }];
      }
      const newStatus = transition === 'close' ? closedStatus : waitingStatus;
      await update(surface, { status_id: newStatus }, true, { suppressContactNotifications, suppressInternalNotifications });
      expect(state.rows.tickets.find(row => row.ticket_id === child)?.status_id).toBe(newStatus);
      const childEvents = state.events.filter(event => event.eventType === 'TICKET_STATUS_CHANGED' && event.payload.ticketId === child);
      expect(childEvents).toHaveLength(1);
      expect(childEvents[0].payload).toMatchObject({
        newStatusId: newStatus, suppressContactNotifications, suppressInternalNotifications,
      });
    });
  });
});

it('locks the native optimized snapshot without attributes or collaboration', async () => {
  state.rows.ticket_bundle_settings = [];
  state.rows.tickets[0].assigned_team_id = team;
  await update('cached', { assigned_to: null });
  expect(state.lockedTicketReads[0]).toBe(master);
  expect(state.rows.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null });
  expect(state.rows.ticket_resources.filter(row => row.ticket_id === master)).toEqual([]);
});

it('locks the bundled children when propagating and never when previewing', async () => {
  const preview = await transaction(trx, conn =>
    previewBundleStatusPropagation(conn, tenant, master, closedStatus)) as Awaited<ReturnType<typeof previewBundleStatusPropagation>>;
  expect(preview.affectedChildren.map(row => row.ticket_id)).toEqual([child]);
  expect(state.lockedTicketBatches).toEqual([]);

  await update('REST', { status_id: closedStatus }, true);
  expect(state.lockedTicketBatches).toContainEqual(
    expect.objectContaining({ expression: 'tickets as t', targets: ['t'], orderBy: 't.ticket_id', ids: [child] }));
});

describe.each(['REST', 'cached'])('%s team assignment with real close rules', surface => {
  beforeEach(() => {
    state.rows.ticket_bundle_settings = [];
    state.rows.tickets[0].assigned_to = null;
    state.rows.board_close_rules = [{ board_id: board, is_enabled: true, required_fields: ['assigned_to'] }];
  });

  it.each(['omitted', 'null', 'explicit', 'existing'])('closes with the resolved principal (%s)', async assignment => {
    if (assignment === 'existing') state.rows.tickets[0].assigned_to = principal;
    const expectedPrincipal = ['explicit', 'existing'].includes(assignment) ? principal : lead;
    await update(surface, {
      status_id: closedStatus,
      assigned_team_id: team,
      ...(assignment === 'null' ? { assigned_to: null } : {}),
      ...(assignment === 'explicit' ? { assigned_to: principal } : {}),
    });
    expect(state.rows.tickets[0]).toMatchObject({
      status_id: closedStatus, is_closed: true, assigned_to: expectedPrincipal, assigned_team_id: team,
    });
    const resources = state.rows.ticket_resources.filter(row => row.ticket_id === master);
    expect(resources.map(row => row.additional_user_id).sort()).toEqual(
      (expectedPrincipal === lead ? [member] : [lead, member]).sort(),
    );
    expect(resources.every(row => row.assigned_to === expectedPrincipal && row.role === 'team_member')).toBe(true);
    const closes = state.events.filter(event => event.eventType === 'TICKET_CLOSED' && event.payload.ticketId === master);
    expect(closes).toHaveLength(1);
    expect(closes[0].payload.changes.status_id).toMatchObject({ new: closedStatus });
  });

  it('rolls back the resolved team and resources when another close rule fails', async () => {
    state.rows.board_close_rules[0].required_fields.push('category_id');
    const before = structuredClone(state.rows.tickets);
    const resourcesBefore = structuredClone(state.rows.ticket_resources);
    await expect(update(surface, { status_id: closedStatus, assigned_team_id: team, assigned_to: null }))
      .rejects.toMatchObject(surface === 'REST'
        ? { message: 'Ticket close rules not satisfied', details: [expect.objectContaining({ missing_fields: ['category_id'] })] }
        : { failures: [expect.objectContaining({ meta: { missing_fields: ['category_id'] } })] });
    // Prove the real core ran before validation, but none of its writes survived.
    expect(state.writes.some(write => write.table === 'ticket_resources' && write.data !== 'delete')).toBe(true);
    expect(state.rows.tickets).toEqual(before);
    expect(state.rows.ticket_resources).toEqual(resourcesBefore);
    expect(state.events).toEqual([]);
    expect(state.hooks).toEqual([]);
  });

  it('refuses closing when the same write drops the principal and team', async () => {
    await update(surface, { assigned_team_id: team });
    const before = structuredClone(state.rows.tickets);
    const resourcesBefore = structuredClone(state.rows.ticket_resources);
    state.events = [];
    await expect(update(surface, { status_id: closedStatus, assigned_to: null }))
      .rejects.toMatchObject(surface === 'REST'
        ? { message: 'Ticket close rules not satisfied', details: [expect.objectContaining({ missing_fields: ['assigned_to'] })] }
        : { failures: [expect.objectContaining({ meta: { missing_fields: ['assigned_to'] } })] });
    expect(state.rows.tickets).toEqual(before);
    expect(state.rows.ticket_resources).toEqual(resourcesBefore);
    expect(state.events).toEqual([]);
  });
});

describe.each(['REST', 'cached'])('%s team updates through real bundle propagation', surface => {
  it.each([false, true])('drops the team unless explicitly supplied when clearing a principal (%s)', async explicitTeam => {
    state.rows.ticket_bundle_settings = [];
    await update(surface, { assigned_team_id: team });
    state.rows.ticket_resources.find(row => row.ticket_id === master && row.additional_user_id === member).role = 'support';
    state.rows.ticket_resources.push({ tenant, ticket_id: master, assigned_to: principal, additional_user_id: support, role: 'support' });
    state.events = [];
    await update(surface, { assigned_to: null, ...(explicitTeam ? { assigned_team_id: team } : {}) });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: explicitTeam ? lead : null, assigned_team_id: explicitTeam ? team : null });
    const resources = state.rows.ticket_resources.filter(row => row.ticket_id === master);
    if (explicitTeam) expect(resources.every(row => row.assigned_to === lead)).toBe(true);
    else expect(resources).toEqual([]);
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED' && event.payload.ticketId === master)).toHaveLength(explicitTeam ? 1 : 0);
    if (!explicitTeam) expect(state.events.find(event => event.eventType === 'TICKET_UPDATED' && event.payload.ticketId === master)?.payload.changes)
      .toMatchObject({ assigned_to: { old: principal, new: null }, assigned_team_id: { old: team, new: null } });
  });

  it('keeps the team and support roles on person-only reassignment', async () => {
    state.rows.ticket_bundle_settings = [];
    await update(surface, { assigned_team_id: team });
    state.rows.ticket_resources.find(row => row.ticket_id === master && row.additional_user_id === member).role = 'support';
    await update(surface, { assigned_to: lead });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: lead, assigned_team_id: team });
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === master)).toEqual([
      expect.objectContaining({ assigned_to: lead, additional_user_id: member, role: 'support' }),
    ]);
  });

  it('leaves a legacy team-only ticket alone on an unrelated edit', async () => {
    Object.assign(state.rows.tickets[0], { assigned_to: null, assigned_team_id: team });
    await update(surface, { title: 'Renamed' });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: team, title: 'Renamed' });
  });

  it.each(['board', 'client'])('drops the team after a %s-only move releases a seat technician', async placement => {
    state.rows.tickets[0].assigned_team_id = team;
    state.rows.boards = [{ board_id: id(81), is_inactive: false }];
    // A board move re-validates the ticket's stored priority against the destination board
    // (D3): give it a matching, non-ITIL priority row so that check passes independently of
    // the team drop under test.
    state.rows.priorities = [{ priority_id: id(14), item_type: 'ticket', is_from_itil_standard: false }];
    state.rows.ticket_resources.push({ tenant, ticket_id: master, assigned_to: principal, additional_user_id: member, role: 'team_member' });
    state.rows.co_managed_seat_assignments = [{ user_id: principal, arrangement_id: id(80), state: 'active' }];
    vi.mocked(releaseSeatTicketOnMove).mockImplementation(releaseSeatTicketOnMoveCore);
    await update(surface, placement === 'board' ? { board_id: id(81), status_id: openStatus } : { client_id: id(82) });
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: null, assigned_team_id: null, updated_by: actor });
    expect(state.rows.ticket_resources.filter(row => row.ticket_id === master)).toEqual([]);
    const assigned = state.events.filter(event => event.eventType === 'TICKET_ASSIGNED' && event.payload.ticketId === master);
    expect(assigned).toHaveLength(0);
  });

  it.each([
    ['open', false], ['open', true], ['closed', true], ['close', false], ['close', true], ['reopen', true],
  ] as const)('drops team-owned child assignments (%s, resources: %s)', async (mode, withResources) => {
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
    // Both teamed and unteamed children become fully unassigned.
    state.rows.tickets.splice(1, 0, { ...state.rows.tickets[1], ticket_id: id(16), assigned_team_id: null });
    state.rows.ticket_resources.push({ tenant, ticket_id: id(16), assigned_to: childPrincipal,
      additional_user_id: support, role: 'support' });
    const boundary = mode === 'close' || mode === 'reopen';
    await update(surface, { assigned_to: null,
      ...(boundary ? { status_id: mode === 'close' ? closedStatus : openStatus } : {}),
    }, boundary ? true : undefined);
    expect(state.lockedTicketBatches).toContainEqual({
      expression: boundary ? 'tickets as t' : 'tickets',
      targets: boundary ? ['t'] : [],
      orderBy: boundary ? 't.ticket_id' : 'ticket_id',
      ids: [child, id(16)],
    });
    expect(state.rows.tickets.every(ticket => ticket.assigned_to === null)).toBe(true);
    expect(state.rows.tickets.find(ticket => ticket.ticket_id === child).assigned_team_id).toBeNull();
    expect(state.rows.ticket_resources).toEqual([]);
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toEqual([]);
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
