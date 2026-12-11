import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import { v4 as uuidv4 } from 'uuid';
import { TextEncoder as NodeTextEncoder } from 'util';

import { TestContext } from '../../../../test-utils/testContext';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { getTicketSlaDeadlineExplanation } from '@alga-psa/tickets/actions/ticketBentoActions';
import {
  buildSlaEffectiveInputsSnapshot,
  type SlaDeadlineExplanation,
} from '@alga-psa/shared/lib/sla/slaDeadlineExplanation';

/**
 * Plan pl-cffdf170 (SLA deadline explanation), against a migrated database:
 *  T001 — the account keeps the recorded inputs after the policy is edited
 *  T003 — a legacy ticket's missing evidence is identified, and unauthorized
 *         or cross-tenant reads are rejected
 */

const dbRef = vi.hoisted(() => ({
  knex: null as any,
  tenant: null as string | null,
}));

const authRef = vi.hoisted(() => ({
  user: null as any,
  canReadTicket: true,
  recordAllowed: true,
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      if (!dbRef.knex || !dbRef.tenant) {
        throw new Error('Test tenant transaction not initialized');
      }
      return { knex: dbRef.knex, tenant: dbRef.tenant };
    }),
  };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => any) => async (...args: any[]) => {
    if (!authRef.user) {
      throw new Error('Authentication required');
    }
    return action(authRef.user, { tenant: authRef.user.tenant }, ...args);
  },
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: IUserWithRoles, resource?: string, action?: string) =>
    resource === 'ticket' && action === 'read' ? authRef.canReadTicket : false,
  ),
}));

// The per-record policy has its own suites; here it is a switch so this file
// proves the explanation is withheld whenever that policy says no.
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async () => {
    if (!authRef.recordAllowed) throw new Error('Permission denied: Cannot access ticket');
    return {};
  }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const globalForVitest = globalThis as { TextEncoder: typeof NodeTextEncoder };
globalForVitest.TextEncoder = NodeTextEncoder;

process.env.DB_PORT = process.env.DB_PORT === '6432' ? '5432' : process.env.DB_PORT;
if (process.env.DB_HOST === 'pgbouncer') {
  process.env.DB_HOST = 'localhost';
}

const { describeWithDb } = await import('../../../../test-utils/requireDb');
const describeDb = await describeWithDb();

const HOOK_TIMEOUT = 120_000;

const {
  beforeAll: setupContext,
  beforeEach: resetContext,
  afterEach: rollbackContext,
  afterAll: cleanupContext,
} = TestContext.createHelpers();

const STARTED = '2026-11-02T22:00:00.000Z';
const RESPONSE_DUE = '2026-11-02T23:00:00.000Z';
const RESOLUTION_DUE = '2026-11-03T06:00:00.000Z';

function isExplanation(value: unknown): value is SlaDeadlineExplanation {
  return typeof value === 'object' && value !== null && 'phases' in value;
}

describeDb('Ticket SLA deadline explanation DB integration', () => {
  let context: TestContext;
  let boardId: string | null = null;
  let statusId: string | null = null;

  beforeAll(async () => {
    context = await setupContext({
      runSeeds: true,
      cleanupTables: ['sla_audit_log', 'tickets', 'sla_policy_targets', 'sla_policies'],
      clientName: 'SLA Explanation Integration Client',
      userType: 'internal',
    });
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    context = await resetContext();
    dbRef.knex = context.db;
    dbRef.tenant = context.tenantId;
    boardId = null;
    statusId = null;
    setAuthUser();
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    authRef.user = null;
    dbRef.knex = null;
    dbRef.tenant = null;
    await rollbackContext();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await cleanupContext();
  }, HOOK_TIMEOUT);

  function setAuthUser(
    overrides: Partial<IUserWithRoles> = {},
    options: { canReadTicket?: boolean; recordAllowed?: boolean } = {},
  ) {
    authRef.user = {
      ...context.user,
      tenant: context.tenantId,
      user_id: context.userId,
      user_type: 'internal',
      roles: [],
      ...overrides,
    };
    authRef.canReadTicket = options.canReadTicket ?? true;
    authRef.recordAllowed = options.recordAllowed ?? true;
  }

  async function ensureBoard(): Promise<string> {
    if (boardId) return boardId;
    const existing = await context.db('boards').where({ tenant: context.tenantId }).first('board_id');
    if (existing?.board_id) {
      boardId = existing.board_id as string;
      return boardId;
    }
    boardId = uuidv4();
    await context.db('boards').insert({
      tenant: context.tenantId,
      board_id: boardId,
      board_name: `SLA Board ${boardId.slice(0, 8)}`,
      is_default: true,
    });
    return boardId;
  }

  async function ensureTicketStatus(): Promise<string> {
    if (statusId) return statusId;
    const existing = await context.db('statuses')
      .where({ tenant: context.tenantId, status_type: 'ticket' })
      .first('status_id');
    if (existing?.status_id) {
      statusId = existing.status_id as string;
      return statusId;
    }
    const columns = await context.db('statuses').columnInfo();
    statusId = uuidv4();
    const row: Record<string, unknown> = {
      tenant: context.tenantId,
      status_id: statusId,
      status_type: 'ticket',
      is_closed: false,
      is_default: true,
      order_number: 1000,
      created_by: context.userId,
    };
    if (columns.name) row.name = `SLA Open ${statusId.slice(0, 8)}`;
    if (columns.status_name) row.status_name = `SLA Open ${statusId.slice(0, 8)}`;
    if (columns.board_id) row.board_id = await ensureBoard();
    if (columns.item_type) row.item_type = 'ticket';
    await context.db('statuses').insert(row);
    return statusId;
  }

  async function createPolicy(tenantId: string, name: string): Promise<string> {
    const policyId = uuidv4();
    await context.db('sla_policies').insert({ tenant: tenantId, sla_policy_id: policyId, policy_name: name });
    return policyId;
  }

  async function createSlaTicket(options: {
    tenantId?: string;
    clientId?: string;
    userId?: string;
    ticketId?: string;
    policyId: string;
    totalPauseMinutes?: number;
  }): Promise<string> {
    const tenantId = options.tenantId ?? context.tenantId;
    const ticketId = options.ticketId ?? uuidv4();
    const own = tenantId === context.tenantId;
    await context.db('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `SLAX-${tenantId.slice(0, 4)}-${ticketId.slice(0, 8)}`,
      title: `SLA explanation ${ticketId.slice(0, 8)}`,
      client_id: options.clientId ?? context.clientId,
      board_id: own ? await ensureBoard() : null,
      status_id: own ? await ensureTicketStatus() : null,
      entered_by: options.userId ?? context.userId,
      entered_at: STARTED,
      updated_at: STARTED,
      is_closed: false,
      sla_policy_id: options.policyId,
      sla_started_at: STARTED,
      sla_response_due_at: RESPONSE_DUE,
      sla_resolution_due_at: RESOLUTION_DUE,
      sla_total_pause_minutes: options.totalPauseMinutes ?? 0,
    });
    return ticketId;
  }

  async function logStarted(
    tenantId: string,
    ticketId: string,
    policy: { id: string; name: string },
    options: { withSnapshot: boolean; timezone?: string },
  ) {
    const snapshot = buildSlaEffectiveInputsSnapshot(
      { sla_policy_id: policy.id, policy_name: policy.name },
      { priority_id: null, response_time_minutes: 60, resolution_time_minutes: 480 },
      {
        schedule_id: uuidv4(),
        schedule_name: `${policy.name} hours`,
        timezone: options.timezone ?? 'Australia/Sydney',
        is_24x7: false,
        entries: [{ day_of_week: 2, start_time: '09:00', end_time: '17:00', is_enabled: true }],
        holidays: [],
      },
      new Date(STARTED),
    );
    await context.db('sla_audit_log').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      event_type: 'sla_started',
      event_data: JSON.stringify({
        policy_id: policy.id,
        policy_name: policy.name,
        response_target_minutes: 60,
        resolution_target_minutes: 480,
        response_due_at: RESPONSE_DUE,
        resolution_due_at: RESOLUTION_DUE,
        ...(options.withSnapshot ? { effective_inputs: snapshot } : {}),
      }),
      created_at: STARTED,
    });
  }

  it('T001 keeps reporting the recorded inputs and deadline after the policy is edited', async () => {
    const policyId = await createPolicy(context.tenantId, 'Gold');
    const ticketId = await createSlaTicket({ policyId });
    await logStarted(context.tenantId, ticketId, { id: policyId, name: 'Gold' }, { withSnapshot: true });

    await context.db('sla_policies')
      .where({ tenant: context.tenantId, sla_policy_id: policyId })
      .update({ policy_name: 'Gold (revised)' });

    const result = await getTicketSlaDeadlineExplanation(ticketId);
    if (!isExplanation(result)) throw new Error(`Expected an explanation, got ${JSON.stringify(result)}`);

    expect(result.phases.response.inputs?.policyName).toBe('Gold');
    expect(result.phases.response.inputs?.targetMinutes).toBe(60);
    expect(result.phases.response.inputs?.schedule?.timezone).toBe('Australia/Sydney');
    expect(result.phases.response.inputs?.schedule?.schedule_name).toBe('Gold hours');
    expect(result.phases.response.recordedDueAt).toBe(RESPONSE_DUE);
    expect(result.phases.resolution.inputs?.targetMinutes).toBe(480);
    expect(result.phases.resolution.recordedDueAt).toBe(RESOLUTION_DUE);
    expect(result.phases.response.gaps).toEqual([]);
    expect(result.phases.response.discrepancies).toEqual([]);
    expect(result.phases.resolution.discrepancies).toEqual([]);
    expect(result.discrepancies).toEqual([]);
    // Today's name is context only.
    expect(result.currentPolicy).toEqual({ policyId, policyName: 'Gold (revised)' });
  });

  it('T003 identifies the evidence a legacy ticket never recorded', async () => {
    const policyId = await createPolicy(context.tenantId, 'Legacy policy');

    const withoutSchedule = await createSlaTicket({ policyId });
    await logStarted(context.tenantId, withoutSchedule, { id: policyId, name: 'Legacy policy' }, { withSnapshot: false });
    const partial = await getTicketSlaDeadlineExplanation(withoutSchedule);
    if (!isExplanation(partial)) throw new Error(`Expected an explanation, got ${JSON.stringify(partial)}`);
    expect(partial.phases.resolution.inputs?.schedule).toBeNull();
    expect(partial.phases.resolution.inputs?.policyName).toBe('Legacy policy');
    expect(partial.phases.resolution.gaps).toEqual(['schedule_not_recorded']);

    const withoutEvents = await createSlaTicket({ policyId, totalPauseMinutes: 45 });
    const bare = await getTicketSlaDeadlineExplanation(withoutEvents);
    if (!isExplanation(bare)) throw new Error(`Expected an explanation, got ${JSON.stringify(bare)}`);
    expect(bare.events).toEqual([]);
    expect(bare.gaps).toEqual(['no_audit_events', 'pause_history_missing']);
    expect(bare.phases.response.inputs).toBeNull();
    expect(bare.phases.response.gaps).toEqual(['start_event_missing']);
    expect(bare.phases.response.recordedDueAt).toBe(RESPONSE_DUE);
    // The current policy is offered as context, never as the recorded input.
    expect(bare.currentPolicy?.policyName).toBe('Legacy policy');
  });

  it('T003 rejects client users, users without ticket:read and record-level denials', async () => {
    const policyId = await createPolicy(context.tenantId, 'Gold');
    const ticketId = await createSlaTicket({ policyId });
    await logStarted(context.tenantId, ticketId, { id: policyId, name: 'Gold' }, { withSnapshot: true });

    setAuthUser({ user_type: 'client' });
    const asClient = await getTicketSlaDeadlineExplanation(ticketId);
    expect(isExplanation(asClient)).toBe(false);
    expect(JSON.stringify(asClient)).toMatch(/internal-only/i);

    setAuthUser({}, { canReadTicket: false });
    const withoutRead = await getTicketSlaDeadlineExplanation(ticketId);
    expect(isExplanation(withoutRead)).toBe(false);
    expect(JSON.stringify(withoutRead)).toMatch(/cannot read ticket/i);

    setAuthUser({}, { recordAllowed: false });
    const recordDenied = await getTicketSlaDeadlineExplanation(ticketId);
    expect(isExplanation(recordDenied)).toBe(false);
    expect(JSON.stringify(recordDenied)).toMatch(/cannot access ticket/i);

    for (const refused of [asClient, withoutRead, recordDenied]) {
      expect(JSON.stringify(refused)).not.toContain('Gold');
      expect(JSON.stringify(refused)).not.toContain('Australia/Sydney');
    }
  });

  it('T003 never reads another tenant\'s ticket or audit events', async () => {
    const otherTenantId = await createTenant(context.db, 'SLA Explanation Foreign Tenant');
    const otherClientId = await createClient(context.db, otherTenantId, 'Foreign Client');
    const marker = uuidv4();
    const otherUserId = await createUser(context.db, otherTenantId, {
      username: `foreign-${marker}`,
      email: `foreign-${marker}@example.com`,
      user_type: 'internal',
    });
    const foreignPolicyId = await createPolicy(otherTenantId, 'Foreign secret policy');

    // A ticket that exists only in the other tenant cannot be read at all.
    const foreignOnly = await createSlaTicket({
      tenantId: otherTenantId,
      clientId: otherClientId,
      userId: otherUserId,
      policyId: foreignPolicyId,
    });
    await logStarted(otherTenantId, foreignOnly, { id: foreignPolicyId, name: 'Foreign secret policy' }, {
      withSnapshot: true,
      timezone: 'Europe/Zurich',
    });
    const refused = await getTicketSlaDeadlineExplanation(foreignOnly);
    expect(isExplanation(refused)).toBe(false);
    expect(JSON.stringify(refused)).toMatch(/not found/i);
    expect(JSON.stringify(refused)).not.toContain('Foreign secret policy');
    expect(JSON.stringify(refused)).not.toContain('Europe/Zurich');

    // The same ticket id in both tenants yields only this tenant's evidence.
    const sharedId = uuidv4();
    const policyId = await createPolicy(context.tenantId, 'Gold');
    await createSlaTicket({ ticketId: sharedId, policyId });
    await logStarted(context.tenantId, sharedId, { id: policyId, name: 'Gold' }, { withSnapshot: true });
    await createSlaTicket({
      tenantId: otherTenantId,
      clientId: otherClientId,
      userId: otherUserId,
      ticketId: sharedId,
      policyId: foreignPolicyId,
    });
    await logStarted(otherTenantId, sharedId, { id: foreignPolicyId, name: 'Foreign secret policy' }, {
      withSnapshot: true,
      timezone: 'Europe/Zurich',
    });

    const own = await getTicketSlaDeadlineExplanation(sharedId);
    if (!isExplanation(own)) throw new Error(`Expected an explanation, got ${JSON.stringify(own)}`);
    expect(own.events).toHaveLength(1);
    expect(own.phases.response.inputs?.policyName).toBe('Gold');
    expect(own.currentPolicy?.policyName).toBe('Gold');
    expect(JSON.stringify(own)).not.toContain('Foreign secret policy');
    expect(JSON.stringify(own)).not.toContain('Europe/Zurich');
  });
});
