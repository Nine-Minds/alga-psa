import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const runtime = vi.hoisted(() => ({
  db: null as any,
  user: null as any,
  published: [] as Array<{ eventType: string; payload: any }>,
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: any) => async (...args: any[]) => {
      const { runWithTenant } = await import('@alga-psa/db');
      return runWithTenant(runtime.user.tenant, () =>
        action(runtime.user, { tenant: runtime.user.tenant }, ...args),
      );
    },
    localizeActionError: async (result: unknown) => result,
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: runtime.db, tenant: runtime.user?.tenant }),
  };
});

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/event-bus/publishers')>();
  const capture = async (event: { eventType: string; payload: any }) => {
    runtime.published.push(event);
  };
  return {
    ...actual,
    publishEvent: vi.fn(capture),
    publishBuiltWorkflowPayload: vi.fn(capture),
    publishStoredWorkflowEvent: vi.fn(capture),
    publishWorkflowEvent: vi.fn(capture),
  };
});

import type { InboundActionDefinition } from '../../../../shared/inboundWebhooks/actions/registry';
import { ticketInboundActions } from '../../../../packages/tickets/src/actions/inboundActions';
import { createTicketWithSideEffects } from '../../../../shared/services/tickets/createTicketWithSideEffects';
import * as mappings from '../../../../shared/inboundWebhooks/externalEntityMappings';
import { withTransaction } from '@alga-psa/db';

describe('inbound and composed ticket team writes with the real TicketModel', () => {
  let db: Knex;
  let tenantId: string;
  let clientId: string;
  let userId: string;
  let boardId: string;
  let openStatusId: string;
  let priorityId: string;
  const table = (name: string) => tenantDb(db, tenantId).table(name);

  beforeAll(async () => {
    db = await createTestDbConnection();
    runtime.db = db;
    tenantId = await createTenant(db, `Team rule ${uuidv4().slice(0, 8)}`);
    clientId = await createClient(db, tenantId, 'Team rule Client');
    userId = await createUser(db, tenantId, { first_name: 'Team', last_name: 'Writer', user_type: 'internal' });
    boardId = uuidv4();
    await table('boards').insert({ tenant: tenantId, board_id: boardId, board_name: 'Import Board', is_default: true });
    openStatusId = uuidv4();
    await table('statuses').insert({
      tenant: tenantId, status_id: openStatusId, board_id: boardId, name: 'Open', status_type: 'ticket',
      item_type: 'ticket', order_number: 1, is_default: true, is_closed: false,
    });
    priorityId = uuidv4();
    await table('priorities').insert({
      tenant: tenantId, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket',
      order_number: 1, color: '#808080', created_by: userId,
    });
    runtime.user = { user_id: userId, user_type: 'internal', tenant: tenantId };
  }, 180_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, 180_000);

  beforeEach(() => {
    runtime.published.length = 0;
  });

  const input = () => ({ title: `Team ticket ${uuidv4()}`, client_id: clientId, board_id: boardId, status_id: openStatusId, priority_id: priorityId });
  const context = () => ({ tenant: tenantId, webhookSlug: 'team-rule', deliveryId: uuidv4(), headers: {}, rawBody: {}, idempotencyKey: null });
  const create = ticketInboundActions.find(action => action.name === 'createTicket')! as InboundActionDefinition;
  const update = ticketInboundActions.find(action => action.name === 'updateTicketByExternalId')! as InboundActionDefinition;

  async function team(leadless = false) {
    const teamId = uuidv4();
    const lead = await createUser(db, tenantId, { user_type: 'internal' });
    const member = await createUser(db, tenantId, { user_type: 'internal' });
    const inactive = await createUser(db, tenantId, { user_type: 'internal', is_inactive: true });
    await table('teams').insert({ tenant: tenantId, team_id: teamId, team_name: `Team ${teamId}`, manager_id: leadless ? null : lead });
    await table('team_members').insert([lead, member, inactive].map(user_id => ({ tenant: tenantId, team_id: teamId, user_id })));
    return { teamId, lead, member };
  }

  it.each([false, true])('applies inbound create and update teams (explicit user: %s)', async explicitUser => {
    const { teamId, lead, member } = await team();
    const fields = { assigned_team_id: teamId, ...(explicitUser ? { assigned_to: userId } : {}) };
    const created = await create.handle(context(), { ...input(), ...fields });
    expect(created.success).toBe(true);
    const baseline = await create.handle(context(), input());
    const lookup = vi.spyOn(mappings, 'lookupAlgaEntityByExternalId').mockResolvedValue({ algaEntityId: baseline.entityId } as any);
    try {
      const updated = await update.handle(context(), { external_id: 'mapped-ticket', ...fields });
      expect(updated.success).toBe(true);
      for (const ticketId of [created.entityId, updated.entityId]) {
        expect(await table('tickets').where({ ticket_id: ticketId }).first()).toMatchObject({ assigned_team_id: teamId, assigned_to: explicitUser ? userId : lead });
        expect((await table('ticket_resources').where({ ticket_id: ticketId }).pluck('additional_user_id')).sort())
          .toEqual((explicitUser ? [lead, member] : [member]).sort());
      }
      // Inbound create has the same event policy as a manually assigned user:
      // one TICKET_CREATED per ticket, no separate TICKET_ASSIGNED.
      expect(runtime.published.filter(event => event.eventType === 'TICKET_CREATED')).toHaveLength(2);
      // The applied team is announced to its lead and members; the client is not
      // addressed, and this action publishes no TICKET_UPDATED, as it never did.
      const assignments = runtime.published.filter(event => event.eventType === 'TICKET_ASSIGNED');
      expect(assignments).toHaveLength(1);
      expect(assignments[0].payload).toMatchObject({ suppressContactNotifications: true });
      expect(assignments[0].payload.suppressInternalNotifications).toBeUndefined();
      expect(runtime.published.filter(event => event.eventType === 'TICKET_UPDATED')).toHaveLength(0);
    } finally { lookup.mockRestore(); }
  });

  it.each([false, true])('reassigns a webhook-created team ticket without resupplying its team (promote member: %s)', async promoteMember => {
    const { teamId, lead, member } = await team();
    const created = await create.handle(context(), { ...input(), assigned_team_id: teamId });
    expect(created.success).toBe(true);
    expect(await table('ticket_resources').where({ ticket_id: created.entityId }))
      .toEqual([expect.objectContaining({ assigned_to: lead, additional_user_id: member })]);
    const lookup = vi.spyOn(mappings, 'lookupAlgaEntityByExternalId').mockResolvedValue({ algaEntityId: created.entityId } as any);
    try {
      const nextAssignee = promoteMember ? member : userId;
      runtime.published.length = 0;
      expect(await update.handle(context(), { external_id: 'mapped-ticket', assigned_to: nextAssignee }))
        .toMatchObject({ success: true });
      expect(await table('tickets').where({ ticket_id: created.entityId }).first())
        .toMatchObject({ assigned_to: nextAssignee, assigned_team_id: teamId });
      expect(await table('ticket_resources').where({ ticket_id: created.entityId }))
        .toEqual(promoteMember ? [] : [expect.objectContaining({ assigned_to: nextAssignee, additional_user_id: member, role: 'team_member' })]);
      // A delivery that applies no team publishes what it published before the
      // team rule: nothing of its own.
      expect(runtime.published.filter(event => event.eventType === 'TICKET_UPDATED')).toHaveLength(0);
      expect(runtime.published.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(0);
    } finally { lookup.mockRestore(); }
  });

  it('refuses inbound create and update atomically with the readable reason', async () => {
    const { teamId } = await team(true);
    const fields = { ...input(), assigned_team_id: teamId };
    const rejected = await create.handle(context(), fields);
    expect(rejected).toMatchObject({ success: false, message: 'Team lead not found', metadata: { code: 'VALIDATION_ERROR', reason: 'team_lead_missing' } });
    expect(await table('tickets').where({ title: fields.title })).toHaveLength(0);
    const baseline = await create.handle(context(), input());
    const before = await table('tickets').where({ ticket_id: baseline.entityId }).first();
    const lookup = vi.spyOn(mappings, 'lookupAlgaEntityByExternalId').mockResolvedValue({ algaEntityId: baseline.entityId } as any);
    try {
      const result = await update.handle(context(), { external_id: 'mapped-ticket', title: 'Must roll back', assigned_team_id: teamId });
      expect(result).toMatchObject({ success: false, message: 'Team lead not found', metadata: { code: 'VALIDATION_ERROR' } });
      expect(await table('tickets').where({ ticket_id: baseline.entityId }).first()).toMatchObject({ title: before.title, assigned_team_id: null, assigned_to: null });
    } finally { lookup.mockRestore(); }
  });

  it.each([false, true])('covers input.ticket and idempotent teamId composition (%s)', async explicitUser => {
    const { teamId, lead, member } = await team();
    const result = await withTransaction(db, trx => createTicketWithSideEffects(trx, tenantId, {
      actor: { type: 'user', userId },
      ticket: { ...input(), assigned_team_id: teamId, assigned_to: explicitUser ? userId : undefined },
      teamId,
    }));
    expect(await table('tickets').where({ ticket_id: result.ticketId }).first()).toMatchObject({ assigned_team_id: teamId, assigned_to: explicitUser ? userId : lead });
    expect((await table('ticket_resources').where({ ticket_id: result.ticketId }).pluck('additional_user_id')).sort())
      .toEqual((explicitUser ? [lead, member] : [member]).sort());
    expect(runtime.published.filter(event => event.eventType === 'TICKET_CREATED')).toHaveLength(1);
    expect(runtime.published.filter(event => event.eventType === 'TICKET_ASSIGNED')).toHaveLength(1);
  });

  it('rolls composed creation back for a leadless team inside input.ticket', async () => {
    const { teamId } = await team(true);
    const fields = input();
    await expect(withTransaction(db, trx => createTicketWithSideEffects(trx, tenantId, {
      actor: { type: 'system' }, ticket: { ...fields, assigned_team_id: teamId },
    }))).rejects.toMatchObject({ kind: 'team_lead_missing' });
    expect(await table('tickets').where({ title: fields.title })).toHaveLength(0);
    expect(runtime.published).toHaveLength(0);
  });
});
