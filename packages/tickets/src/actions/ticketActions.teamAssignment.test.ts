import { beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the real actions, model, assignment core and removal core. Persistence
// and unrelated effects are doubled; the database suite covers FK/rollback behavior.
const state = vi.hoisted(() => ({
  rows: {} as Record<string, any[]>,
  hooks: [] as Array<() => Promise<unknown>>,
  writes: [] as string[],
  events: [] as any[],
}));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenant = id(1), ticketId = id(2), teamId = id(3), lead = id(4), member = id(5), otherMember = id(6);
const actor = id(7), explicit = id(8), master = id(9), board = id(10), status = id(11), priority = id(12), client = id(13);

function trx(table: string): any {
  const source = state.rows[table] ??= [];
  let selected = source;
  const query: any = {
    where(criteria: any, value?: any) {
      const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
      selected = selected.filter(row => entries.every(([key, val]) => row[String(key).split('.').pop()!] === val));
      return query;
    },
    andWhere: (key: string, value: any) => query.where(key, value),
    whereIn(key: string, values: any[]) { selected = selected.filter(row => values.includes(row[key])); return query; },
    select: () => query,
    first: async () => selected[0] && { ...selected[0] },
    pluck: async (key: string) => selected.map(row => row[key]),
    insert(data: any) {
      state.writes.push(table);
      selected = (Array.isArray(data) ? data : [data]).map(row => ({ ...row }));
      source.push(...selected);
      return query;
    },
    update(data: any) {
      state.writes.push(table);
      selected.forEach(row => Object.assign(row, data));
      return query;
    },
    delete() {
      state.writes.push(table);
      state.rows[table] = source.filter(row => !selected.includes(row));
      return query;
    },
    returning: async () => selected.map(row => ({ ...row })),
    then: (resolve: any, reject: any) => Promise.resolve(selected.map(row => ({ ...row }))).then(resolve, reject),
  };
  return query;
}
trx.fn = { now: () => new Date() };

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any) => ({ table: conn, tenantJoin: (query: any) => query }),
  createTenantKnex: async () => ({ knex: trx }),
  withTransaction: async (_db: unknown, callback: (conn: any) => Promise<unknown>) => {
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
  },
  registerAfterCommit: (_trx: unknown, hook: () => Promise<unknown>) => state.hooks.push(hook),
  recordTicketAssigneeChange: vi.fn(), recordSeatTicketCreated: vi.fn(),
  releaseSeatTicketOnMove: async () => ({ assigneeCleared: false }),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: actor, user_type: 'internal' }, { tenant }, ...args),
  withOptionalAuth: (fn: any) => fn, localizeActionError: (error: any) => error,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('../lib/ticketCreateAuthorization', () => ({ assertTicketCreateAllowed: vi.fn(), assertTicketUpdateAllowed: vi.fn() }));
vi.mock('../lib/ticketFieldReferences', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/ticketFieldReferences')>(),
  findPriorityBoardTypeProblem: async () => null, findTicketUpdatePriorityBoardTypeProblem: async () => null,
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: vi.fn() }));
vi.mock('@alga-psa/shared/services/numberingService', () => ({ SharedNumberingService: { getNextNumber: async () => 'T-1' } }));
vi.mock('@alga-psa/shared/lib/tickets/boardDefaultWatchers', () => ({ applyBoardDefaultWatchers: async () => ({}) }));
vi.mock('@alga-psa/shared/lib/ticketChecklists', () => ({ applyMatchingChecklistTemplates: vi.fn() }));
vi.mock('@alga-psa/shared/lib/ticketRequesterDisplay', () => ({
  loadTicketRequesterIdentity: async () => ({}), resolveTicketRequesterLabel: () => undefined,
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>(), writeTicketActivity: vi.fn(),
}));
vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/tickets/ticketLifecycleEvents')>(),
  captureTicketTransitionSnapshot: async () => ({}), publishTicketTransitionsAfterCommit: vi.fn(),
}));
vi.mock('@alga-psa/shared/inboundWebhooks/externalEntityMappings', () => ({
  lookupAlgaEntityByExternalId: async () => ({ algaEntityId: ticketId }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: async (event: any) => { state.events.push(event); },
  publishEvent: vi.fn(), publishStoredWorkflowEvent: vi.fn(), publishBuiltWorkflowPayload: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { addTicket, updateTicket } from './ticketActions';
import { ticketInboundActions } from './inboundActions';
import { TicketModel } from '@alga-psa/shared/models/ticketModel';
import { removeTeamFromTicketCore } from '@alga-psa/shared/services/tickets/teamAssignmentCore';
import { recordTicketAssigneeChange } from '@alga-psa/db';
import { publishTicketTransitionsAfterCommit } from '@alga-psa/shared/lib/tickets/ticketLifecycleEvents';

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  state.events = []; state.hooks = []; state.writes = [];
  state.rows = {
    tickets: [{ ticket_id: ticketId, tenant, title: 'Before', assigned_to: null, assigned_team_id: null,
      master_ticket_id: master, board_id: board, status_id: status, client_id: client, priority_id: priority }],
    teams: [{ team_id: teamId, manager_id: lead }],
    team_members: [lead, member, otherMember].map(user_id => ({ team_id: teamId, user_id, is_inactive: false })),
    ticket_resources: [], ticket_bundle_settings: [{ master_ticket_id: master, mode: 'sync_updates' }],
    statuses: [{ status_id: status, is_closed: false }],
  };
  vi.spyOn(TicketModel, 'validateBusinessRules').mockResolvedValue({ valid: true });
  vi.spyOn(TicketModel, 'resolveTicketBillingProfileId').mockResolvedValue(null);
});

async function update(surface: string) {
  const patch = { assigned_team_id: teamId, title: 'Changed' };
  if (surface === 'ordinary') return updateTicket(ticketId, patch);
  return ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!.handle({
    tenant, webhookSlug: 'team-lock', deliveryId: id(20), headers: {}, rawBody: {}, idempotencyKey: null,
  }, { external_id: 'external', ...patch });
}

describe.each(['ordinary', 'inbound'])('%s team updates through the core', surface => {
  it('refuses implicit assignment on a sync_updates child before writing or publishing', async () => {
    const message = 'This ticket is bundled; workflow fields are locked (assigned_to). Update the master ticket instead.';
    if (surface === 'inbound') {
      // The webhook runner handles non-team errors from actions after rollback.
      await expect(update(surface)).rejects.toThrow(message);
    } else {
      expect(await update(surface)).toMatchObject({ actionError: message });
    }
    expect(state.rows.tickets[0]).toMatchObject({ title: 'Before', assigned_to: null, assigned_team_id: null });
    expect(state.rows.ticket_resources).toEqual([]);
    expect(state.writes).toEqual([]);
    expect(state.events).toEqual([]);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
    expect(publishTicketTransitionsAfterCommit).not.toHaveBeenCalled();
  });

  it.each(['link_only', null, undefined])('allows implicit assignment on an unlocked child (mode %s)', async mode => {
    state.rows.ticket_bundle_settings = mode === undefined ? [] : [{ master_ticket_id: master, mode }];
    const result = await update(surface);
    expect(surface === 'ordinary' ? result === 'success' : (result as any).success).toBe(true);
    expect(state.rows.tickets[0]).toMatchObject({ title: 'Changed', assigned_to: lead, assigned_team_id: teamId });
    expect(state.rows.ticket_resources).toEqual([member, otherMember].map(additional_user_id => expect.objectContaining({
      additional_user_id, assigned_to: lead, role: 'team_member',
    })));
    expect(recordTicketAssigneeChange).toHaveBeenCalledTimes(1);
  });

  it('allows a team change without changing the locked existing principal', async () => {
    state.rows.tickets[0].assigned_to = explicit;
    await update(surface);
    expect(state.rows.tickets[0]).toMatchObject({ assigned_to: explicit, assigned_team_id: teamId });
    expect(state.rows.ticket_resources).toHaveLength(3);
    expect(recordTicketAssigneeChange).not.toHaveBeenCalled();
  });
});

describe('Quick Add support roles through creation and removal cores', () => {
  it.each([undefined, explicit])('retains selected support agents after remove_all (principal %s)', async assignedTo => {
    const form = new FormData();
    for (const [key, value] of Object.entries({
      title: 'Selected support', client_id: client, board_id: board, status_id: status, priority_id: priority,
      assigned_team_id: teamId, additional_agent_ids: JSON.stringify([member]),
      ...(assignedTo ? { assigned_to: assignedTo } : {}),
    })) form.set(key, value);
    const created: any = await addTicket(form);
    expect(created.ticket_id).toBeTruthy();
    expect(created.assigned_to).toBe(assignedTo ?? lead);
    const resources = () => state.rows.ticket_resources.filter(row => row.ticket_id === created.ticket_id);
    expect(resources().filter(row => row.additional_user_id === member)).toEqual([
      expect.objectContaining({ role: 'support', assigned_to: assignedTo ?? lead }),
    ]);
    expect(resources().find(row => row.additional_user_id === otherMember)).toMatchObject({ role: 'team_member' });
    expect(resources()).toHaveLength(assignedTo ? 3 : 2);
    expect(state.events.filter(event => event.eventType === 'TICKET_CREATED')).toHaveLength(1);
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);

    await removeTeamFromTicketCore(trx as any, tenant, actor, created.ticket_id, { mode: 'remove_all' });
    expect(resources()).toEqual([expect.objectContaining({ additional_user_id: member, role: 'support' })]);
    expect(state.rows.tickets.find(row => row.ticket_id === created.ticket_id)).toMatchObject({
      assigned_team_id: null, assigned_to: assignedTo ?? lead,
    });
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);
  });
});
