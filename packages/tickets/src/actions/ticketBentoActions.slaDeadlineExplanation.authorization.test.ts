// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Plan pl-cffdf170 T003: the SLA deadline explanation is tenant scoped and
 * withheld from anyone who may not read the ticket.
 */

type Row = Record<string, any>;

const h = vi.hoisted(() => ({
  currentUser: null as any,
  tenant: 'tenant-a',
  canReadTicket: true,
  recordAllowed: true,
  /** tenant -> table -> rows */
  data: {} as Record<string, Record<string, Record<string, any>[]>>,
  tablesRead: [] as Array<{ tenant: string; table: string }>,
  authorizeRecord: vi.fn(),
  /** What the seat lookup answers: null for MSP staff, a list (possibly empty) for a seat technician. */
  seatAudience: null as string[] | null,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(h.currentUser, { tenant: h.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    resource === 'ticket' && action === 'read' ? h.canReadTicket : false,
  ),
}));
vi.mock('../lib/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: (...args: any[]) => h.authorizeRecord(...args),
}));
vi.mock('@alga-psa/core', () => ({ workedMinutes: vi.fn() }));
vi.mock('@alga-psa/shared/lib/humanWork/seatAssigneeAudience', () => ({
  resolveSeatAssigneeAudience: vi.fn(async () => h.seatAudience),
}));

function scopedBuilder(tenant: string, tableExpression: string) {
  const table = tableExpression.split(' ')[0];
  h.tablesRead.push({ tenant, table });
  let rows: Row[] = [...(h.data[tenant]?.[table] ?? [])];
  const builder: any = {
    where: (criteria: Row | string, value?: unknown) => {
      const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
      for (const [column, expected] of entries as Array<[string, unknown]>) {
        const key = column.split('.').pop() as string;
        rows = rows.filter((row) => row[key] === expected);
      }
      return builder;
    },
    whereNot: (column: string, value: unknown) => {
      const key = column.split('.').pop() as string;
      rows = rows.filter((row) => row[key] !== value);
      return builder;
    },
    orderBy: () => builder,
    select: () => builder,
    first: async () => rows[0],
    then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
  };
  return builder;
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: { raw: (sql: string) => sql } })),
  withTransaction: vi.fn(async (knex: any, callback: (trx: any) => unknown) => callback(knex)),
  tenantDb: (_conn: unknown, tenant: string) => ({
    table: (expression: string) => scopedBuilder(tenant, expression),
    tenantJoin: (builder: unknown) => builder,
  }),
}));

import { getTicketSlaDeadlineExplanation } from './ticketBentoActions';

const STARTED = '2026-11-02T22:00:00.000Z';
const RESPONSE_DUE = '2026-11-02T23:00:00.000Z';
const RESOLUTION_DUE = '2026-11-03T06:00:00.000Z';

function seedTenant(tenant: string, ticketId: string, policyName: string) {
  h.data[tenant] = {
    tickets: [
      {
        tenant,
        ticket_id: ticketId,
        client_id: `${tenant}-client`,
        sla_policy_id: `${tenant}-policy`,
        sla_started_at: STARTED,
        sla_response_due_at: RESPONSE_DUE,
        sla_resolution_due_at: RESOLUTION_DUE,
        sla_response_at: null,
        sla_response_met: null,
        sla_resolution_at: null,
        sla_resolution_met: null,
        sla_paused_at: null,
        sla_total_pause_minutes: 0,
      },
    ],
    sla_policies: [{ tenant, sla_policy_id: `${tenant}-policy`, policy_name: policyName }],
    sla_audit_log: [
      {
        tenant,
        log_id: `${tenant}-log-1`,
        ticket_id: ticketId,
        event_type: 'sla_started',
        created_at: STARTED,
        triggered_by: null,
        triggered_by_name: null,
        event_data: {
          policy_id: `${tenant}-policy`,
          policy_name: policyName,
          response_target_minutes: 60,
          resolution_target_minutes: 480,
          response_due_at: RESPONSE_DUE,
          resolution_due_at: RESOLUTION_DUE,
        },
      },
    ],
  };
}

const isExplanation = (value: unknown): value is { phases: any; events: any[]; currentPolicy: any } =>
  typeof value === 'object' && value !== null && 'phases' in value;

describe('getTicketSlaDeadlineExplanation access', () => {
  beforeEach(() => {
    h.tenant = 'tenant-a';
    h.currentUser = { user_id: 'user-a', user_type: 'internal', tenant: 'tenant-a' };
    h.canReadTicket = true;
    h.recordAllowed = true;
    h.seatAudience = null;
    h.data = {};
    h.tablesRead = [];
    h.authorizeRecord.mockReset();
    h.authorizeRecord.mockImplementation(async ({ tenant, ticketId }) => {
      if (!h.data[tenant]?.tickets?.some((row) => row.ticket_id === ticketId)) {
        throw new Error('Ticket not found');
      }
      if (!h.recordAllowed) throw new Error('Permission denied: Cannot access ticket');
      return {};
    });
    seedTenant('tenant-a', 'ticket-a', 'Gold');
    seedTenant('tenant-b', 'ticket-b', 'Foreign secret policy');
  });

  it('returns the account to an internal user who may read the ticket, from their tenant only', async () => {
    const result = await getTicketSlaDeadlineExplanation('ticket-a');

    if (!isExplanation(result)) throw new Error(`Expected an explanation, got ${JSON.stringify(result)}`);
    expect(result.phases.response.inputs?.policyName).toBe('Gold');
    expect(result.events).toHaveLength(1);
    expect(result.currentPolicy).toEqual({ policyId: 'tenant-a-policy', policyName: 'Gold' });
    expect(h.authorizeRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenant: 'tenant-a', ticketId: 'ticket-a', action: 'read' }),
    );
    // Every table was read through the session tenant's scope.
    expect(h.tablesRead.length).toBeGreaterThan(0);
    expect(h.tablesRead.every((read) => read.tenant === 'tenant-a')).toBe(true);
    expect(h.tablesRead.map((read) => read.table)).toEqual(
      expect.arrayContaining(['tickets', 'sla_audit_log', 'sla_policies']),
    );
  });

  it('rejects a ticket id that belongs to another tenant without reading its evidence', async () => {
    const result = await getTicketSlaDeadlineExplanation('ticket-b');

    expect(isExplanation(result)).toBe(false);
    expect(result).toEqual({ permissionError: 'Permission denied: Cannot access ticket' });
    expect(JSON.stringify(result)).not.toContain('Foreign secret policy');
    expect(h.tablesRead.some((read) => read.tenant !== 'tenant-a')).toBe(false);
    expect(h.tablesRead.some((read) => read.table === 'sla_audit_log')).toBe(false);
    expect(h.authorizeRecord).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenant: 'tenant-a', ticketId: 'ticket-b', action: 'read' }),
    );
    expect(h.tablesRead).toEqual([]);
  });

  it('rejects a user without ticket:read before any SLA evidence is read', async () => {
    h.canReadTicket = false;

    const result = await getTicketSlaDeadlineExplanation('ticket-a');

    expect(result).toEqual({ permissionError: expect.stringMatching(/cannot read ticket/i) });
    expect(h.tablesRead).toEqual([]);
  });

  it('rejects a user the per-record ticket policy denies', async () => {
    h.recordAllowed = false;

    const result = await getTicketSlaDeadlineExplanation('ticket-a');

    expect(result).toEqual({ permissionError: expect.stringMatching(/cannot access ticket/i) });
    expect(h.tablesRead.some((read) => read.table === 'sla_audit_log')).toBe(false);
    expect(h.tablesRead.some((read) => read.table === 'sla_policies')).toBe(false);
  });

  it('rejects client portal users outright', async () => {
    h.currentUser = { user_id: 'contact-user', user_type: 'client', tenant: 'tenant-a' };

    const result = await getTicketSlaDeadlineExplanation('ticket-a');

    expect(isExplanation(result)).toBe(false);
    expect(JSON.stringify(result)).toMatch(/internal-only/i);
    expect(h.tablesRead).toEqual([]);
    expect(h.authorizeRecord).not.toHaveBeenCalled();
  });

  describe('SLA corrections', () => {
    const REASON = 'Customer confirmed the fix on the phone before the deadline';
    const AUTHOR = 'Morgan Manager';

    beforeEach(() => {
      h.data['tenant-a'].sla_audit_log.push({
        tenant: 'tenant-a',
        log_id: 'tenant-a-log-correction',
        ticket_id: 'ticket-a',
        event_type: 'sla_corrected',
        created_at: '2026-11-03T09:00:00.000Z',
        triggered_by: 'manager-1',
        triggered_by_name: AUTHOR,
        event_data: {
          phase: 'resolution',
          reason: REASON,
          prior: { met: false },
          corrected: { met: true },
        },
      });
    });

    it('gives MSP staff who may read the ticket the reason and the author of a correction', async () => {
      const result = await getTicketSlaDeadlineExplanation('ticket-a');

      if (!isExplanation(result)) throw new Error(`Expected an explanation, got ${JSON.stringify(result)}`);
      const correction = result.events.find((event) => event.type === 'sla_corrected');
      expect(correction).toMatchObject({
        actorId: 'manager-1',
        actorName: AUTHOR,
        detail: { reason: REASON },
      });
    });

    it.each([
      ['a co-managed technician', ['seat-user']],
      ['a co-managed technician whose seat is not live', []],
    ])('gives %s neither the reason nor the author of a correction', async (_label, audience) => {
      h.seatAudience = audience;

      const result = await getTicketSlaDeadlineExplanation('ticket-a');

      if (!isExplanation(result)) throw new Error(`Expected an explanation, got ${JSON.stringify(result)}`);
      expect(result.events.map((event) => event.type)).toEqual(['sla_started']);
      const payload = JSON.stringify(result);
      expect(payload).not.toContain(REASON);
      expect(payload).not.toContain(AUTHOR);
      expect(payload).not.toContain('manager-1');
      expect(payload).not.toContain('sla_corrected');
      // The clocks are still explained from the remaining events.
      expect(result.phases.response.inputs?.policyName).toBe('Gold');
    });
  });
});
