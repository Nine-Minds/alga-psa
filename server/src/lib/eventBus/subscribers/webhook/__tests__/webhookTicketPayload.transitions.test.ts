import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntity: async () => [] } }));

import {
  buildTicketWebhookPayload,
  type TicketWebhookSourceEvent,
} from '../webhookTicketPayload';
import { EventSchemas } from '@alga-psa/event-schemas';
import { buildTicketAssignedPayload } from '@alga-psa/shared/lib/tickets/ticketWorkflowEventPayloads';

const TENANT = '11111111-1111-1111-1111-111111111111';
const TICKET_ID = 'ticket-transition-1';
const NEW_ASSIGNEE = '22222222-2222-4222-8222-222222222222';

const TRANSITION_FIELDS = [
  'previous_priority_id', 'previous_priority_name', 'new_priority_id', 'new_priority_name',
  'previous_assigned_to', 'previous_assigned_to_name',
  'sla_policy_id', 'sla_policy_name', 'sla_stage', 'sla_target_at', 'sla_breached_at', 'sla_overdue_seconds',
];

/** Lookup rows keyed by table and id; `tickets` reads return the current `ticket`. */
const rows: Record<string, Record<string, Record<string, unknown>>> = {
  priorities: { 'p-low': { priority_name: 'Low' }, 'p-high': { priority_name: 'High' } },
  users: { 'u-1': { first_name: 'Pat', last_name: 'Lee' }, [NEW_ASSIGNEE]: { first_name: 'Sam', last_name: 'Roe' } },
  statuses: { 's-closed': { name: 'Closed', is_closed: true }, 's-open': { name: 'Open', is_closed: false } },
  sla_policies: { 'sla-1': { policy_name: 'Standard' } },
};
let ticket: Record<string, unknown>;
let wheres: Array<[string, Record<string, unknown>]>;

const knex: any = (table: string) => {
  const name = table.split(' ')[0];
  const bound: Record<string, unknown> = {};
  const chain: any = {
    leftJoin: () => chain,
    select: () => chain,
    where: (first: unknown, second?: unknown) => {
      Object.assign(bound, typeof first === 'object' ? first : { [String(first)]: second });
      return chain;
    },
    first: async () => {
      wheres.push([name, bound]);
      if (name === 'tickets') return ticket;
      return Object.values(bound).map((value) => rows[name]?.[String(value)]).find(Boolean);
    },
  };
  return chain;
};
knex.raw = (sql: string) => sql;

const build = (eventType: TicketWebhookSourceEvent['eventType'], extra: Record<string, unknown> = {}) =>
  buildTicketWebhookPayload(
    { eventType, timestamp: '2026-12-22T09:00:00.000Z', payload: { tenantId: TENANT, ticketId: TICKET_ID, ...extra } },
    knex,
  );

const pick = (payload: Record<string, any>, prefix: RegExp) =>
  Object.fromEntries(Object.entries(payload).filter(([key]) => prefix.test(key)));

beforeEach(() => {
  wheres = [];
  ticket = { ticket_id: TICKET_ID, status_id: 's-open', priority_id: 'p-low', assigned_to: 'u-1', assigned_to_name: 'Pat Lee' };
});

describe('ticket transition payloads', () => {
  it('priority_changed carries both priorities with their names', async () => {
    const payload = await build('TICKET_PRIORITY_CHANGED', { previousPriorityId: 'p-low', newPriorityId: 'p-high' });
    expect(pick(payload, /^(previous|new)_/)).toEqual({
      previous_priority_id: 'p-low', previous_priority_name: 'Low', new_priority_id: 'p-high', new_priority_name: 'High',
    });
  });

  it('unassigned names the removed user, and never presents a team as one', async () => {
    const user = await build('TICKET_UNASSIGNED', { previousAssigneeId: 'u-1', previousAssigneeType: 'user' });
    expect(pick(user, /^previous_/)).toEqual({ previous_assigned_to: 'u-1', previous_assigned_to_name: 'Pat Lee' });

    const team = await build('TICKET_UNASSIGNED', { previousAssigneeId: 'team-1', previousAssigneeType: 'team' });
    expect(pick(team, /^previous_/)).toEqual({ previous_assigned_to: null, previous_assigned_to_name: null });
  });

  it('reopened carries the closed status it left', async () => {
    const payload = await build('TICKET_REOPENED', { previousStatusId: 's-closed', newStatusId: 's-open' });
    expect(pick(payload, /^previous_/)).toEqual({ previous_status_id: 's-closed', previous_status_name: 'Closed' });
  });

  it('sla_stage_breached carries the policy, stage, deadline and overrun', async () => {
    const payload = await build('TICKET_SLA_STAGE_BREACHED', {
      slaPolicyId: 'sla-1', stage: 'resolution', targetAt: '2026-12-22T08:00:00.000Z',
      breachedAt: '2026-12-22T09:00:00.000Z', overdueBySeconds: 3600,
    });
    expect(pick(payload, /^sla_/)).toEqual({
      sla_policy_id: 'sla-1', sla_policy_name: 'Standard', sla_stage: 'resolution',
      sla_target_at: '2026-12-22T08:00:00.000Z', sla_breached_at: '2026-12-22T09:00:00.000Z', sla_overdue_seconds: 3600,
    });
  });

  it('keeps every lookup inside the tenant', async () => {
    await build('TICKET_PRIORITY_CHANGED', { previousPriorityId: 'p-low', newPriorityId: 'p-high' });
    await build('TICKET_UNASSIGNED', { previousAssigneeId: 'u-1', previousAssigneeType: 'user' });
    await build('TICKET_REOPENED', { previousStatusId: 's-open', newStatusId: 's-closed' });
    await build('TICKET_SLA_STAGE_BREACHED', { slaPolicyId: 'sla-1', stage: 'resolution' });
    const lookups = wheres.filter(([table]) => table !== 'tickets');
    expect(lookups.map(([table]) => table)).toEqual([
      'priorities', 'priorities', 'priorities', 'users', 'statuses', 'statuses', 'sla_policies',
    ]);
    for (const [table, bound] of lookups) expect(Object.values(bound), table).toContain(TENANT);
  });
});

describe('the ticket after the change', () => {
  const CLOSED_AT = '2026-12-22T09:00:00.000Z';
  const closed = { status_id: 's-closed', status_name: 'Closed', is_closed: true, closed_at: CLOSED_AT };
  const reassigned = { assigned_to: NEW_ASSIGNEE, assigned_to_name: 'Sam Roe' };

  it.each([
    ['TICKET_CREATED', {}, { title: 'Renamed', ...reassigned }],
    ['TICKET_UPDATED', {}, { priority_id: 'p-high', priority_name: 'High', board_id: 'b-2', board_name: 'Projects' }],
    ['TICKET_STATUS_CHANGED', { previousStatusId: 's-open', newStatusId: 's-closed' }, closed],
    ['TICKET_ASSIGNED', { userId: NEW_ASSIGNEE }, reassigned],
    ['TICKET_CLOSED', { closedAt: CLOSED_AT }, closed],
    ['TICKET_COMMENT_ADDED', { comment: { content: 'Hi' } }, { response_state: 'awaiting_client', ...reassigned }],
    ['TICKET_RESPONSE_STATE_CHANGED', { newResponseState: 'awaiting_client' }, { response_state: 'awaiting_client', ...closed }],
  ] as const)('is what %s carries right after another event', async (eventType, extra, change) => {
    const before = await build('TICKET_UPDATED');
    expect(before).toMatchObject({ status_id: 's-open', is_closed: false, assigned_to: 'u-1' });

    ticket = { ...ticket, ...change };
    const payload = await build(eventType, extra);

    expect(payload).toMatchObject(change);
    for (const field of TRANSITION_FIELDS) expect(payload).not.toHaveProperty(field);
  });
});

describe('a ticket row that disagrees with the transition', () => {
  const REOPENED_AT = '2026-12-22T09:00:00.000Z';
  const closed = {
    ticket_id: TICKET_ID, status_id: 's-closed', status_name: 'Closed', is_closed: true,
    closed_at: '2026-12-21T09:00:00.000Z', updated_at: new Date('2026-12-21T09:00:00.000Z'),
  };
  const open = {
    ...closed, status_id: 's-open', status_name: 'Open', is_closed: false, closed_at: null, updated_at: new Date(REOPENED_AT),
  };
  const reopened = { previousStatusId: 's-closed', newStatusId: 's-open', reopenedAt: REOPENED_AT };

  // The client portal publishes TICKET_REOPENED inside its open transaction.
  it('does not reach ticket.reopened or the status_changed after it', async () => {
    ticket = closed;
    expect(await build('TICKET_REOPENED', reopened)).toMatchObject({
      status_id: 's-open', status_name: 'Open', is_closed: false, closed_at: null, updated_at: REOPENED_AT,
      previous_status_id: 's-closed', previous_status_name: 'Closed',
    });

    ticket = open;
    expect(await build('TICKET_STATUS_CHANGED', reopened)).toMatchObject({
      status_id: 's-open', status_name: 'Open', is_closed: false, closed_at: null, previous_status_id: 's-closed',
    });
  });

  // ticketActions, the client portal and the REST service publish TICKET_CLOSED inside their open transaction.
  it('does not reach ticket.closed', async () => {
    const CLOSED_AT = '2026-12-22T10:00:00.000Z';
    ticket = open;
    expect(await build('TICKET_CLOSED', { closedAt: CLOSED_AT, changes: { status_id: { old: 's-open', new: 's-closed' } } }))
      .toMatchObject({ status_id: 's-closed', status_name: 'Closed', is_closed: true, closed_at: CLOSED_AT, updated_at: CLOSED_AT });

    // Without a stated status or close time, only the closure is known.
    expect(await build('TICKET_CLOSED')).toMatchObject({
      status_id: 's-open', status_name: 'Open', is_closed: true, closed_at: '2026-12-22T09:00:00.000Z',
    });
  });

  it('keeps the row\'s own close time when only the status differs', async () => {
    ticket = { ...closed, status_id: 's-resolved', status_name: 'Resolved' };
    expect(await build('TICKET_CLOSED', { closedAt: REOPENED_AT, changes: { status_id: { new: 's-closed' } } }))
      .toMatchObject({ status_name: 'Closed', is_closed: true, closed_at: closed.closed_at, updated_at: closed.updated_at });
  });

  it('does not reach ticket.status_changed once the ticket has moved on', async () => {
    ticket = open;
    expect(await build('TICKET_STATUS_CHANGED', { previousStatusId: 's-open', newStatusId: 's-closed', changedAt: '2026-12-22T08:00:00.000Z' }))
      .toMatchObject({ status_id: 's-closed', status_name: 'Closed', is_closed: true, closed_at: '2026-12-22T08:00:00.000Z' });

    ticket = closed;
    expect(await build('TICKET_STATUS_CHANGED', { previousStatusId: 's-closed', newStatusId: 's-open' }))
      .toMatchObject({ status_id: 's-open', status_name: 'Open', is_closed: false, closed_at: null });
  });

  it('does not reach ticket.assigned, read from the payload the bus hands over', async () => {
    const { payload } = EventSchemas.TICKET_ASSIGNED.parse({
      id: '33333333-3333-4333-8333-333333333333', eventType: 'TICKET_ASSIGNED', timestamp: '2026-12-22T09:00:00.000Z',
      payload: {
        tenantId: '11111111-1111-4111-8111-111111111111', occurredAt: '2026-12-22T09:00:00.000Z',
        ...buildTicketAssignedPayload({
          ticketId: '44444444-4444-4444-8444-444444444444', userId: NEW_ASSIGNEE, newAssigneeId: NEW_ASSIGNEE, newAssigneeType: 'user',
        }),
      },
    });
    expect(payload).not.toHaveProperty('newAssigneeId');
    ticket = { ...open, assigned_to: 'u-1', assigned_to_name: 'Pat Lee' };
    expect(await build('TICKET_ASSIGNED', { ...payload, tenantId: TENANT, ticketId: TICKET_ID }))
      .toMatchObject({ assigned_to: NEW_ASSIGNEE, assigned_to_name: 'Sam Roe' });

    // A team is never presented as the assigned user.
    expect(await build('TICKET_ASSIGNED', { newAssigneeId: 'team-1', newAssigneeType: 'team' }))
      .toMatchObject({ assigned_to: 'u-1', assigned_to_name: 'Pat Lee' });
  });

  it('keeps the priority and the empty assignee the event states', async () => {
    ticket = { ticket_id: TICKET_ID, priority_id: 'p-low', priority_name: 'Low', assigned_to: 'u-1', assigned_to_name: 'Pat Lee' };
    expect(await build('TICKET_PRIORITY_CHANGED', { previousPriorityId: 'p-low', newPriorityId: 'p-high' }))
      .toMatchObject({ priority_id: 'p-high', priority_name: 'High' });
    expect(await build('TICKET_UNASSIGNED', { previousAssigneeId: 'u-1', previousAssigneeType: 'user' }))
      .toMatchObject({ assigned_to: null, assigned_to_name: null });
  });
});
