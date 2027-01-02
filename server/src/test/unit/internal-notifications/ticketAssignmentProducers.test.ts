import { beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise real REST/webhook orchestration, lifecycle payloads and notification
// handlers. Only persistence, unrelated write effects and delivery are doubled.
const state = vi.hoisted(() => ({
  ticket: {} as Record<string, any>,
  resources: [] as Array<{ additional_user_id: string }>,
  committedTicket: {} as Record<string, any>,
  committedResources: [] as Array<{ additional_user_id: string }>,
  deliverImmediately: false,
  inTransaction: false,
  publicationDuringTransaction: [] as string[],
  events: [] as Array<{ eventType: string; payload: Record<string, any> }>,
  notify: vi.fn(async () => undefined),
  auditRows: [] as Array<Record<string, any>>,
}));

function table(name: string, committedRead = false) {
  let updated = false;
  const rows = () => {
    if (name.startsWith('tickets')) return [{ ...(committedRead ? state.committedTicket : state.ticket) }];
    if (name === 'ticket_resources') return committedRead ? state.committedResources : state.resources;
    if (name === 'team_members') return [{ user_id: 'lead' }, { user_id: 'member' }];
    if (name === 'teams') return [{ team_name: 'Support team' }];
    if (name === 'client_portal_visibility_groups') return [{ group_id: 'group' }];
    // Both requesters belong to whichever client the ticket is being saved for.
    if (name === 'contacts') return [{ contact_name_id: 'requester' }];
    if (name === 'users') return [{ first_name: 'Test', last_name: 'Agent' }];
    return [];
  };
  const query: any = {
    select: () => query, where: () => query, whereIn: () => query,
    andWhere: () => query, whereNotNull: () => query,
    forUpdate: () => query, forShare: () => query, forKeyShare: () => query,
    first: async () => rows()[0],
    update: (data: Record<string, any>) => {
      if (!name.startsWith('tickets')) throw new Error(`Unexpected write: ${name}`);
      Object.assign(state.ticket, data);
      updated = true;
      return query;
    },
    insert: async (row: Record<string, any>) => {
      if (name !== 'ticket_audit_logs') throw new Error(`Unexpected write: ${name}`);
      state.auditRows.push(row);
    },
    returning: async () => {
      expect(updated).toBe(true);
      return rows();
    },
    then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows()).then(resolve),
  };
  return query;
}

function createKnex() {
  return {
    raw: vi.fn(),
    transaction: async (callback: (trx: any) => Promise<unknown>) => {
      state.committedTicket = structuredClone(state.ticket);
      state.committedResources = structuredClone(state.resources);
      state.inTransaction = true;
      const trx = {
        isTestTransaction: true,
        raw: vi.fn(),
        commit: vi.fn(async () => {
          state.committedTicket = structuredClone(state.ticket);
          state.committedResources = structuredClone(state.resources);
          state.inTransaction = false;
        }),
        rollback: vi.fn(async () => {
          state.ticket = structuredClone(state.committedTicket);
          state.resources = structuredClone(state.committedResources);
          state.inTransaction = false;
        }),
      };
      try {
        const result = await callback(trx);
        await trx.commit();
        return result;
      } catch (error) {
        await trx.rollback();
        throw error;
      }
    },
  };
}

vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: createKnex() }),
  tenantDb: (conn: any) => ({
    table: (name: string) => table(name, state.deliverImmediately && !conn.isTestTransaction),
    tenantJoin: vi.fn(),
  }),
  releaseSeatTicketOnMove: async () => ({ assigneeCleared: false }),
  recordTicketAssigneeChange: async () => undefined,
}));
vi.mock('@alga-psa/db/reassignTicketResources', () => ({ prepareTicketResourceReassignment: async () => async () => undefined }));
vi.mock('@alga-psa/tickets/lib/ticketCreateAuthorization', () => ({ assertTicketUpdateAllowed: async () => undefined }));
// The destination gate has its own suite; here it clears nothing, so the fake tables only serve the writer.
vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', async importOriginal => ({
  ...await importOriginal<object>(), assertTicketDestinationAllowed: async () => ({}),
}));
vi.mock('@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee', () => ({ assertHumanWorkAssignee: async () => undefined }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({ assertActorMayAssign: async () => undefined }));
vi.mock('@alga-psa/tickets/actions/ticketBundleUtils', () => ({ propagateBundleMasterStatus: async () => undefined }));
// The timeline recorder imports the diff builder from its own module, so double it there as well.
vi.mock('@alga-psa/shared/lib/ticketActivity/curatedTicketDiff', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity/curatedTicketDiff')>(),
  buildCuratedTicketDiffWithLabels: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>(),
  buildCuratedTicketDiffWithLabels: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/shared/services/tickets/teamAssignmentCore', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/shared/services/tickets/teamAssignmentCore')>(),
  applyTicketTeamColumnChange: async (_trx: unknown, _tenant: string, _actor: string, _id: string, change: any) => {
    state.ticket.assigned_team_id = change.nextTeamId;
    state.ticket.assigned_to ??= 'lead';
    state.resources = [{ additional_user_id: 'member' }, { additional_user_id: 'support' }];
  },
}));
vi.mock('@alga-psa/shared/models/ticketModel', () => ({
  TicketModel: {
    updateTicket: async (_id: string, patch: Record<string, any>, tenant: string, _trx: unknown, _activity: unknown, _validationOptions: unknown, publisher: any) => {
      const before = { ...state.ticket };
      Object.assign(state.ticket, patch);
      if (state.ticket.assigned_team_id) state.ticket.assigned_to ??= 'lead';
      const changes = Object.fromEntries(['assigned_to', 'assigned_team_id', 'title']
        .filter(key => before[key] !== state.ticket[key])
        .map(key => [key, { old: before[key], new: state.ticket[key] }]));
      // The inbound webhook action hands the model no publisher, as on main.
      if (publisher) await publisher.publishTicketUpdated({ tenantId: tenant, ticketId: state.ticket.ticket_id, changes });
      return { ...state.ticket };
    },
  },
}));
vi.mock('@alga-psa/shared/inboundWebhooks/externalEntityMappings', () => ({ lookupAlgaEntityByExternalId: async () => ({ algaEntityId: 'ticket' }) }));
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: async (event: any) => publish({ ...event, payload: { ...event.payload, tenantId: 'tenant' } }),
  publishBuiltWorkflowPayload: async (event: any) => publish(event),
}));
vi.mock('@alga-psa/notifications/actions', () => ({ createNotificationFromTemplateInternal: state.notify }));
vi.mock('../../../lib/utils/notificationLinkResolver', () => ({ resolveNotificationLinks: async () => ({ internalUrl: '/ticket', portalUrl: '/portal/ticket' }) }));

import { TicketService } from '../../../lib/api/services/TicketService';
import { ticketInboundActions } from '@alga-psa/tickets/actions/inboundActions';
import { internalNotificationSubscriberTestHarness as subscriber } from '../../../lib/eventBus/subscribers/internalNotificationSubscriber';
import { readAssignedTeamId } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';
import { buildCuratedTicketDiffWithLabels } from '@alga-psa/shared/lib/ticketActivity/curatedTicketDiff';

beforeEach(() => {
  vi.clearAllMocks();
  state.events = [];
  state.auditRows = [];
  state.resources = [{ additional_user_id: 'member' }, { additional_user_id: 'support' }];
  state.deliverImmediately = false;
  state.inTransaction = false;
  state.publicationDuringTransaction = [];
  state.ticket = {
    ticket_id: 'ticket', tenant: 'tenant', ticket_number: 'T-1', title: 'Assignment test',
    status_id: 'status', board_id: 'board', priority_id: 'priority', client_id: 'client',
    assigned_to: null, assigned_team_id: null, contact_name_id: null,
    entered_at: '2026-01-01T00:00:00Z', attributes: {},
  };
});

async function update(surface: string, patch: Record<string, unknown>) {
  if (surface === 'REST') {
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: createKnex() });
    await service.update('ticket', patch as any, { tenant: 'tenant', userId: 'actor' } as any);
  } else {
    const action = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')!;
    expect(await action.handle({
      tenant: 'tenant', webhookSlug: 'team-rule', deliveryId: 'delivery', headers: {}, rawBody: {}, idempotencyKey: null,
    }, { external_id: 'external', ...patch } as any)).toMatchObject({ success: true });
  }
}

async function deliverEvent(event: { eventType: string; payload: Record<string, any> }) {
  const opts = { db: { raw: vi.fn() } as any, propagateErrors: true };
  if (event.eventType === 'TICKET_ASSIGNED') await subscriber.handleTicketAssigned(event as any, opts);
  if (event.eventType === 'TICKET_UPDATED') await subscriber.handleTicketUpdated(event as any, opts);
}

async function publish(event: { eventType: string; payload: Record<string, any> }) {
  state.events.push(event);
  if (state.inTransaction) state.publicationDuringTransaction.push(event.eventType);
  if (state.deliverImmediately) await deliverEvent(event);
}

async function deliver() {
  for (const event of state.events) {
    await deliverEvent(event);
  }
}

it('commits REST team routing and resources before immediately consumed notifications', async () => {
  state.deliverImmediately = true;
  state.ticket.assigned_to = 'previous-user';
  state.resources = [{ additional_user_id: 'previous-support' }];
  await update('REST', { assigned_team_id: 'team', assigned_to: null });
  expect(state.publicationDuringTransaction).toEqual([]);
  expect(state.events.map(event => event.eventType)).toEqual(['TICKET_ASSIGNED', 'TICKET_UPDATED']);
  expect(state.events.find(event => event.eventType === 'TICKET_UPDATED')?.payload.changes).toMatchObject({
    assigned_to: { old: 'previous-user', new: 'lead' },
    assigned_team_id: { old: null, new: 'team' },
  });
  expect(state.notify.mock.calls.map((call: any) => call[1].user_id).sort()).toEqual(['lead', 'member', 'support']);
});

it('publishes no REST assignment/update notification when later transaction work fails', async () => {
  state.deliverImmediately = true;
  vi.mocked(buildCuratedTicketDiffWithLabels).mockRejectedValueOnce(new Error('activity failed'));
  await expect(update('REST', { assigned_team_id: 'team' })).rejects.toThrow('activity failed');
  expect(state.events).toEqual([]);
  expect(state.notify).not.toHaveBeenCalled();
  expect(state.ticket).toMatchObject({ assigned_to: null, assigned_team_id: null });
});

// REST publishes the TICKET_UPDATED it has always published. The webhook action
// publishes nothing of its own, as on main, beyond announcing a team it applies.
const restSurface = (surface: string) => surface === 'REST';

describe.each(['REST', 'webhook'])('%s assignment event delivery', surface => {
  it.each([false, true])('notifies each final staff recipient once (mixed update: %s)', async mixed => {
    await update(surface, { assigned_team_id: 'team', ...(mixed ? { title: 'Changed title' } : {}) });
    expect(state.events.map(event => event.eventType).sort())
      .toEqual(restSurface(surface) ? ['TICKET_ASSIGNED', 'TICKET_UPDATED'] : ['TICKET_ASSIGNED']);
    const assignment = state.events.find(event => event.eventType === 'TICKET_ASSIGNED')!;
    expect(assignment.payload).toMatchObject({
      assignedTeamId: 'team', userId: 'lead', suppressContactNotifications: true,
    });
    // REST's own TICKET_UPDATED tells the staff; the webhook owes them this event.
    expect(assignment.payload.suppressInternalNotifications).toBe(restSurface(surface) ? true : undefined);
    await deliver();
    const notifications = state.notify.mock.calls.map((call: any) => call[1]);
    // The webhook's own event tells the lead and the team's members, nobody else.
    expect(notifications.map(n => n.user_id).sort()).toEqual(restSurface(surface) ? ['lead', 'member', 'support'] : ['lead', 'member']);
    expect(notifications.map(n => n.template_name).sort()).toEqual(restSurface(surface)
      ? ['ticket-reassigned', 'ticket-reassigned', 'ticket-reassigned']
      : ['ticket-assigned', 'ticket-team-assigned']);
  });

  it('publishes no assignment for an individual reassignment on a team-owned ticket', async () => {
    Object.assign(state.ticket, { assigned_team_id: 'team', assigned_to: 'previous-user' });
    await update(surface, { assigned_to: 'lead' });
    expect(state.events.map(event => event.eventType)).toEqual(restSurface(surface) ? ['TICKET_UPDATED'] : []);
    expect(state.ticket).toMatchObject({ assigned_to: 'lead', assigned_team_id: 'team' });
    await deliver();
    expect(state.notify.mock.calls.map((call: any) => call[1].user_id).sort())
      .toEqual(restSurface(surface) ? ['lead', 'member', 'support'] : []);
  });

  it('announces a team switch with an unchanged principal and delivers once', async () => {
    Object.assign(state.ticket, { assigned_team_id: 'previous-team', assigned_to: 'lead' });
    await update(surface, { assigned_team_id: 'team' });
    expect(state.events.map(event => event.eventType).sort())
      .toEqual(restSurface(surface) ? ['TICKET_ASSIGNED', 'TICKET_UPDATED'] : ['TICKET_ASSIGNED']);
    expect(readAssignedTeamId(state.events.find(event => event.eventType === 'TICKET_ASSIGNED')!.payload)).toBe('team');
    await deliver();
    expect(state.notify.mock.calls.map((call: any) => call[1].user_id).sort())
      .toEqual(restSurface(surface) ? ['lead', 'member', 'support'] : ['lead', 'member']);
  });

  it('publishes an ordinary update without any assignment event', async () => {
    Object.assign(state.ticket, { assigned_team_id: 'team', assigned_to: 'lead' });
    await update(surface, { title: 'Changed title' });
    expect(state.events.map(event => event.eventType)).toEqual(restSurface(surface) ? ['TICKET_UPDATED'] : []);
    await deliver();
    expect(state.notify).toHaveBeenCalledTimes(restSurface(surface) ? 3 : 0);
  });

  it('publishes nothing when a delivery repeats the stored routing', async () => {
    Object.assign(state.ticket, { assigned_team_id: 'team', assigned_to: 'lead' });
    state.events = [];
  state.auditRows = [];
    await update(surface, { assigned_to: 'lead', assigned_team_id: 'team' });
    expect(state.events.filter(event => event.eventType === 'TICKET_ASSIGNED')).toEqual([]);
    await deliver();
    expect(state.notify.mock.calls.map((call: any) => call[1].template_name)).not.toContain('ticket-assigned');
  });
});

describe('REST update of a ticket shared with a contact group', () => {
  const rung = async (patch: Record<string, unknown>) => {
    Object.assign(state.ticket, { assigned_to: 'lead', contact_name_id: 'requester', contact_group_id: 'old-group' });
    await update('REST', patch);
    await deliver();
    return state.notify.mock.calls.map((call: any) => call[1].template_name);
  };

  it.each([
    ['another group', { contact_group_id: 'group' }],
    ['no group', { contact_group_id: null }],
    ['another group next to an unchanged requester', { contact_group_id: 'group', contact_name_id: 'requester' }],
  ])('notifies nobody in-app for %s', async (_name, patch) => {
    expect(await rung(patch)).toEqual([]);
    expect(state.events.map(event => event.eventType)).toEqual(['TICKET_UPDATED']);
  });

  it.each([
    ['a new requester', { contact_name_id: 'new-requester', contact_group_id: 'group' }],
    ['a new location', { location_id: 'location', contact_group_id: 'group' }],
    ['a new description', { attributes: { description: 'text' }, contact_group_id: 'group' }],
    ['a new title', { title: 'Changed title', contact_group_id: 'group' }],
  ])('notifies the staff and the requester of %s', async (_name, patch) => {
    expect(await rung(patch)).toEqual(expect.arrayContaining(['ticket-updated', 'ticket-updated-client']));
  });

  it('notifies the staff but not the old requester of a client change, which drops both group and requester', async () => {
    const templates = await rung({ client_id: 'other-client', location_id: null });
    expect(templates).toContain('ticket-updated');
    expect(templates).not.toContain('ticket-updated-client');
    expect(state.ticket.contact_name_id).toBeNull();
  });
});

it('honors REST internal suppression across both domain events', async () => {
  await update('REST', { assigned_team_id: 'team', suppressContactNotifications: true, suppressInternalNotifications: true });
  expect(state.events.map(event => event.eventType).sort()).toEqual(['TICKET_ASSIGNED', 'TICKET_UPDATED']);
  await deliver();
  expect(state.notify).not.toHaveBeenCalled();
});
