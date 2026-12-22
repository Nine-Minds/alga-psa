import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/tags/models/tagMapping', () => ({ default: { getByEntity: async () => [] } }));

import {
  buildTicketWebhookPayload,
  clearTicketWebhookPayloadCache,
  type TicketWebhookSourceEvent,
} from '../webhookTicketPayload';

const TENANT = '11111111-1111-1111-1111-111111111111';
const TICKET_ID = 'ticket-transition-1';

const TRANSITION_FIELDS = [
  'previous_priority_id', 'previous_priority_name', 'new_priority_id', 'new_priority_name',
  'previous_assigned_to', 'previous_assigned_to_name',
  'sla_policy_id', 'sla_policy_name', 'sla_stage', 'sla_target_at', 'sla_breached_at', 'sla_overdue_seconds',
];

/** Lookup rows keyed by table and id; `tickets` reads return the current `ticket`. */
const rows: Record<string, Record<string, Record<string, unknown>>> = {
  priorities: { 'p-low': { priority_name: 'Low' }, 'p-high': { priority_name: 'High' } },
  users: { 'u-1': { first_name: 'Pat', last_name: 'Lee' } },
  statuses: { 's-closed': { name: 'Closed' } },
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
  clearTicketWebhookPayloadCache();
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
    await build('TICKET_SLA_STAGE_BREACHED', { slaPolicyId: 'sla-1', stage: 'resolution' });
    const lookups = wheres.filter(([table]) => table !== 'tickets');
    expect(lookups.map(([table]) => table)).toEqual(['priorities', 'priorities', 'users', 'sla_policies']);
    for (const [table, bound] of lookups) expect(Object.values(bound), table).toContain(TENANT);
  });
});

describe('the cached ticket row', () => {
  it('is bypassed and refreshed by a transition event', async () => {
    expect((await build('TICKET_UPDATED')).assigned_to).toBe('u-1');
    ticket = { ...ticket, assigned_to: null, assigned_to_name: null };

    const unassigned = await build('TICKET_UNASSIGNED', { previousAssigneeId: 'u-1', previousAssigneeType: 'user' });
    expect(unassigned.assigned_to).toBeNull();
    expect((await build('TICKET_UPDATED')).assigned_to).toBeNull();
  });

  it.each(['TICKET_UPDATED', 'TICKET_STATUS_CHANGED', 'TICKET_ASSIGNED', 'TICKET_CLOSED'] as const)(
    'still serves %s, whose payload gains no field',
    async (eventType) => {
      await build('TICKET_CREATED');
      ticket = { ...ticket, assigned_to: null };
      const payload = await build(eventType);
      expect(payload.assigned_to).toBe('u-1');
      for (const field of TRANSITION_FIELDS) expect(payload).not.toHaveProperty(field);
    },
  );
});
