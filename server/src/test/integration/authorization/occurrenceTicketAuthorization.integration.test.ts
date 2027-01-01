/**
 * alga-2026-0003784: the asset maintenance actions must apply ticket authorization before they link a ticket to
 * an occurrence or change a linked ticket's assignee.
 *
 * Real Postgres, real RBAC rows, real authorization bundles and the real exported actions. Only the session
 * wrapper, the connection factory, `revalidatePath` and event publishing are stubbed.
 *
 * Case numbers follow docs/plans/2026-12-26-occurrence-ticket-assignee-authz-plan.md, section 4. Case 11
 * (concurrent links) stays in assetServiceRepair.integration.test.ts.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { createCoManagedSeatArrangement, setCoManagedSeatBoardScope } from '@alga-psa/co-managed';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { assignTicketToUser, authorizeTicketUpdate } from '../../../../../shared/services/tickets/ticketAssigneeCore';
import { assignTeamToTicketCore } from '../../../../../shared/services/tickets/teamAssignmentCore';
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../test-utils/dbConfig';
import { grantUserPermissions } from '../../../../test-utils/rbacTestHelpers';
import { describeWithDb } from '../../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const session = vi.hoisted(() => ({ tenant: '', user: null as any }));
let db: Knex;

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  const { runWithTenant } = await import('@alga-psa/db');
  return {
    ...actual,
    // The session lookup only; the real boundary's error localization is kept.
    withAuth: (action: any) => async (...args: unknown[]) => runWithTenant(session.tenant, async () =>
      actual.localizeActionError(await action(session.user, { tenant: session.tenant }, ...args))),
  };
});
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db, tenant: session.tenant }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const HOOK_TIMEOUT = 600_000;
const describeDb = await describeWithDb();

type Grant = `${'asset' | 'ticket'}:${'read' | 'update' | 'create'}`;
const OPERATOR: Grant[] = ['asset:read', 'asset:update', 'ticket:read', 'ticket:update'];

const TICKET_NOT_FOUND = { actionError: expect.any(String), messageKey: 'msp/assets:errors.asset.ticketNotFound' };
const DENIED = { permissionError: expect.stringContaining('Permission denied') };
// A ticket the caller can read but not update is not concealed from them.
const UPDATE_DENIED = { permissionError: expect.any(String), messageKey: 'msp/assets:errors.asset.ticketUpdateDenied' };

describeDb('maintenance occurrence ticket authorization', () => {
  let actions: typeof import('@alga-psa/assets/actions/assetActions');

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ databaseName: 'occurrence_ticket_authz_test' });
    actions = await import('@alga-psa/assets/actions/assetActions');
  }, HOOK_TIMEOUT);
  afterAll(async () => { await db?.destroy(); }, HOOK_TIMEOUT);

  const table = (tenant: string, name: string) => tenantDb(db, tenant).table(name);

  async function user(tenant: string, grants: Grant[] = [], overrides: Parameters<typeof createUser>[2] = {}) {
    const userId = await createUser(db, tenant, { user_type: 'internal', ...overrides });
    if (grants.length) {
      await grantUserPermissions(db, tenant, userId, grants.map((grant) => {
        const [resource, action] = grant.split(':');
        return { resource, action };
      }));
    }
    return userId;
  }

  function actAs(tenant: string, userId: string, userType: 'internal' | 'client' = 'internal') {
    session.tenant = tenant;
    session.user = { user_id: userId, user_type: userType, tenant };
  }

  async function board(tenant: string) {
    const boardId = randomUUID();
    await table(tenant, 'boards').insert({ tenant, board_id: boardId, board_name: `Board ${boardId.slice(0, 8)}`, is_default: false });
    return boardId;
  }

  async function occurrence(tenant: string, assetId: string, createdBy: string) {
    const scheduleId = randomUUID();
    await table(tenant, 'asset_maintenance_schedules').insert({
      tenant, schedule_id: scheduleId, asset_id: assetId, schedule_name: 'Quarterly clean', maintenance_type: 'preventive',
      frequency: 'quarterly', frequency_interval: 1, schedule_config: JSON.stringify({}),
      next_maintenance: db.raw("NOW() + INTERVAL '5 days'"), is_active: true, created_by: createdBy,
    });
    const occurrenceId = randomUUID();
    await table(tenant, 'asset_maintenance_occurrences').insert({
      tenant, occurrence_id: occurrenceId, schedule_id: scheduleId, asset_id: assetId,
      due_date: db.raw("NOW() + INTERVAL '5 days'"), status: 'open',
    });
    return occurrenceId;
  }

  async function world(grants: Grant[] = OPERATOR) {
    const tenant = await createTenant(db, `Occurrence authz ${randomUUID().slice(0, 8)}`);
    const clientId = await createClient(db, tenant, 'Maintenance client');
    const operator = await user(tenant, grants);
    const other = await user(tenant);
    const boardId = await board(tenant);
    const assetId = randomUUID();
    await insertTestAssets(db, [{
      tenant, asset_id: assetId, asset_tag: 'WS-1', serial_number: 'WS-1', name: 'Workstation', status: 'active',
      asset_type: 'workstation', client_id: clientId, created_at: db.fn.now(), updated_at: db.fn.now(),
    }]);
    const occurrenceId = await occurrence(tenant, assetId, other);
    actAs(tenant, operator);
    return { tenant, clientId, operator, other, boardId, assetId, occurrenceId };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function ticket(w: { tenant: string; clientId: string; boardId: string; other: string }, fields: Record<string, unknown> = {}) {
    const ticketId = randomUUID();
    await table(w.tenant, 'tickets').insert({
      tenant: w.tenant, ticket_id: ticketId, ticket_number: `M-${ticketId.slice(0, 8)}`, title: 'Maintenance ticket',
      client_id: w.clientId, board_id: w.boardId, entered_by: w.other, ...fields,
    });
    return ticketId;
  }

  /** Puts a ticket on the occurrence without going through the action under test. */
  async function linked(w: World, fields: Record<string, unknown> = {}) {
    const ticketId = await ticket(w, fields);
    await table(w.tenant, 'asset_maintenance_occurrences').where({ occurrence_id: w.occurrenceId }).update({ ticket_id: ticketId });
    return ticketId;
  }

  async function restrict(w: World, rules: Array<{ resource: 'ticket' | 'asset'; action: string; templateKey: string; config?: Record<string, unknown> }>) {
    const created = await createAuthorizationBundle(db, { tenant: w.tenant, name: `Bundle-${randomUUID()}`, actorUserId: w.operator });
    const scope = { tenant: w.tenant, bundleId: created.bundleId, revisionId: created.revisionId, actorUserId: w.operator };
    for (const rule of rules) {
      await upsertBundleRule(db, {
        ...scope, resourceType: rule.resource, action: rule.action, templateKey: rule.templateKey, config: rule.config ?? {},
      } as any);
    }
    await publishBundleRevision(db as any, scope);
    await createBundleAssignment(db, {
      tenant: w.tenant, bundleId: created.bundleId, targetType: 'user', targetId: w.operator, actorUserId: w.operator,
    });
  }

  /** Read only tickets assigned to the operator: everyone else's ticket is hidden. */
  const hideOthersTickets = (w: World) => restrict(w, [{ resource: 'ticket', action: 'read', templateKey: 'assigned' }]);
  /** Every ticket stays readable; update only the tickets the operator entered. */
  const updateOwnTicketsOnly = (w: World) => restrict(w, [{ resource: 'ticket', action: 'update', templateKey: 'own' }]);

  async function snapshot(tenant: string) {
    return {
      tickets: await table(tenant, 'tickets').select('*').orderBy('ticket_id'),
      resources: await table(tenant, 'ticket_resources').select('*').orderBy('assignment_id'),
      associations: await table(tenant, 'asset_associations').select('*').orderBy(['asset_id', 'entity_id']),
      occurrences: await table(tenant, 'asset_maintenance_occurrences').select('*').orderBy('occurrence_id'),
    };
  }

  /** The action's answer, with a throw made comparable, after checking that a refusal wrote nothing. */
  async function refused(tenant: string, run: () => Promise<unknown>, expected: Record<string, unknown>) {
    const before = await snapshot(tenant);
    const result = await run().catch((error: Error) => ({ thrown: error.message }));
    expect.soft(result).toEqual(expected);
    expect(await snapshot(tenant)).toEqual(before);
    return result;
  }

  const link = (w: World, ticketId: string) => actions.createOccurrenceTicket(w.occurrenceId, ticketId);
  const assign = (w: World, assignee: string | null) => actions.setOccurrenceTicketAssignee(w.occurrenceId, assignee);
  const ticketRow = (tenant: string, ticketId: string) => table(tenant, 'tickets').where({ ticket_id: ticketId }).first();

  describe('actions', () => {
    it('1: refuses to link a policy-hidden ticket', async () => {
      const w = await world();
      const hidden = await ticket(w, { assigned_to: w.other });
      await hideOthersTickets(w);
      await refused(w.tenant, () => link(w, hidden), TICKET_NOT_FOUND);
    });

    it('2: refuses to reassign or clear an already linked policy-hidden ticket', async () => {
      const w = await world();
      await linked(w, { assigned_to: w.other });
      await hideOthersTickets(w);
      await refused(w.tenant, () => assign(w, w.operator), TICKET_NOT_FOUND);
      await refused(w.tenant, () => assign(w, null), TICKET_NOT_FOUND);
    });

    it('3: refuses an asset-only operator reassigning a visible ticket', async () => {
      const w = await world(['asset:read', 'asset:update']);
      await linked(w, { assigned_to: w.other });
      await refused(w.tenant, () => assign(w, w.operator), DENIED);
    });

    it('4: refuses a ticket:read operator linking a visible ticket', async () => {
      const w = await world(['asset:read', 'asset:update', 'ticket:read']);
      const visible = await ticket(w);
      await refused(w.tenant, () => link(w, visible), DENIED);
    });

    it('5: refuses to link a ticket the update rule excludes', async () => {
      const w = await world();
      const readOnly = await ticket(w, { assigned_to: w.other });
      await updateOwnTicketsOnly(w);
      await refused(w.tenant, () => link(w, readOnly), UPDATE_DENIED);
    });

    it('5: refuses to reassign a ticket the update rule excludes', async () => {
      const w = await world();
      await linked(w, { assigned_to: w.other });
      await updateOwnTicketsOnly(w);
      await refused(w.tenant, () => assign(w, w.operator), UPDATE_DENIED);
    });

    it('7: answers hidden, missing, other-tenant and malformed ticket ids alike', async () => {
      const w = await world();
      const hidden = await ticket(w, { assigned_to: w.other });
      const foreignWorld = await world();
      const foreign = await ticket(foreignWorld);
      actAs(w.tenant, w.operator);
      await hideOthersTickets(w);
      const answers = [];
      for (const id of [hidden, randomUUID(), foreign, 'not-a-ticket-id']) {
        answers.push(await refused(w.tenant, () => link(w, id), TICKET_NOT_FOUND));
      }
      for (const answer of answers) expect(answer).toEqual(answers[0]);
    });

    it('8: lets an authorized operator link, reassign and clear, keeping resources and team rules', async () => {
      const w = await world();
      const ticketId = await ticket(w);
      const lead = await user(w.tenant);
      const member = await user(w.tenant);
      const next = await user(w.tenant);
      const teamId = randomUUID();
      await table(w.tenant, 'teams').insert({ tenant: w.tenant, team_id: teamId, team_name: 'Field', manager_id: lead });
      await table(w.tenant, 'team_members').insert([lead, member].map((user_id) => ({ tenant: w.tenant, team_id: teamId, user_id })));

      expect(await link(w, ticketId)).toMatchObject({ occurrence_id: w.occurrenceId, ticket_id: ticketId });
      expect(await table(w.tenant, 'asset_associations').where({ asset_id: w.assetId, entity_id: ticketId })).toHaveLength(1);

      await db.transaction((trx) => assignTeamToTicketCore(trx, w.tenant, w.operator, ticketId, teamId));
      expect(await assign(w, next)).toBeUndefined();
      expect(await ticketRow(w.tenant, ticketId)).toMatchObject({ assigned_to: next, assigned_team_id: teamId, updated_by: w.operator });
      // One assignment, one timeline entry, stamped at the same instant as Last Updated, by the acting user from the UI.
      const stamped = await ticketRow(w.tenant, ticketId);
      const entries = await table(w.tenant, 'ticket_audit_logs').where({ ticket_id: ticketId }).whereRaw('occurred_at = ?', [stamped.updated_at]);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ actor_type: 'user', actor_user_id: w.operator, source: 'ui' });
      expect(await table(w.tenant, 'ticket_resources').where({ ticket_id: ticketId })).toEqual([
        expect.objectContaining({ assigned_to: next, additional_user_id: member, role: 'team_member' }),
      ]);

      expect(await assign(w, null)).toBeUndefined();
      expect(await ticketRow(w.tenant, ticketId)).toMatchObject({ assigned_to: null, assigned_team_id: null });
      expect(await table(w.tenant, 'ticket_resources').where({ ticket_id: ticketId })).toEqual([]);
    });

    it('9: keeps the asset denial for an operator who may work the ticket but not the asset', async () => {
      const w = await world();
      const ticketId = await ticket(w);
      const otherClient = await createClient(db, w.tenant, 'Another client');
      await restrict(w, [{ resource: 'asset', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [otherClient] } }]);
      const assetNotFound = { actionError: expect.any(String), messageKey: 'msp/assets:errors.asset.notFoundRefresh' };
      await refused(w.tenant, () => link(w, ticketId), assetNotFound);
      await table(w.tenant, 'asset_maintenance_occurrences').where({ occurrence_id: w.occurrenceId }).update({ ticket_id: ticketId });
      await refused(w.tenant, () => assign(w, w.other), assetNotFound);
    });

    it('10: refuses an inactive or client-portal assignee', async () => {
      const w = await world();
      await linked(w);
      const inactive = await user(w.tenant, [], { is_inactive: true });
      const portal = await user(w.tenant, [], { user_type: 'client' });
      const invalid = { actionError: expect.any(String), messageKey: 'msp/assets:errors.asset.assigneeInvalid' };
      await refused(w.tenant, () => assign(w, inactive), invalid);
      await refused(w.tenant, () => assign(w, portal), invalid);
    });

    it('refuses to set or clear the assignee of a bundled child locked by its master', async () => {
      const w = await world();
      const master = await ticket(w);
      await linked(w, { master_ticket_id: master, assigned_to: w.other });
      await table(w.tenant, 'ticket_bundle_settings').insert({ tenant: w.tenant, master_ticket_id: master, mode: 'sync_updates' });
      const locked = { actionError: expect.any(String), messageKey: 'features/tickets:errors.action.bundledAssignmentLocked' };
      await refused(w.tenant, () => assign(w, w.operator), locked);
      await refused(w.tenant, () => assign(w, null), locked);
    });

    it('lets a link_only bundled child be reassigned', async () => {
      const w = await world();
      const master = await ticket(w);
      const child = await linked(w, { master_ticket_id: master });
      await table(w.tenant, 'ticket_bundle_settings').insert({ tenant: w.tenant, master_ticket_id: master, mode: 'link_only' });
      expect(await assign(w, w.operator)).toBeUndefined();
      expect(await ticketRow(w.tenant, child)).toMatchObject({ assigned_to: w.operator });
    });

    it('refuses a client-portal user who holds ticket:update', async () => {
      const w = await world();
      const portal = await user(w.tenant, [], { user_type: 'client' });
      await grantPortalPermissions(w.tenant, portal, OPERATOR);
      const ticketId = await ticket(w);
      actAs(w.tenant, portal, 'client');
      // Portal principals are already stopped at the asset record check; the shared guard is tested below.
      const assetNotFound = { actionError: expect.any(String), messageKey: 'msp/assets:errors.asset.notFoundRefresh' };
      await refused(w.tenant, () => link(w, ticketId), assetNotFound);
      await table(w.tenant, 'asset_maintenance_occurrences').where({ occurrence_id: w.occurrenceId }).update({ ticket_id: ticketId });
      await refused(w.tenant, () => assign(w, w.other), assetNotFound);
    });
  });

  async function grantPortalPermissions(tenant: string, userId: string, grants: Grant[]) {
    const roleId = randomUUID();
    await table(tenant, 'roles').insert({ tenant, role_id: roleId, role_name: `Portal ${roleId.slice(0, 8)}`, msp: false, client: true });
    for (const grant of grants) {
      const [resource, action] = grant.split(':');
      const existing = await table(tenant, 'permissions').where({ resource, action }).first('permission_id', 'client');
      const permissionId = existing?.permission_id ?? randomUUID();
      if (!existing) await table(tenant, 'permissions').insert({ tenant, permission_id: permissionId, resource, action, msp: true, client: true });
      else await table(tenant, 'permissions').where({ permission_id: permissionId }).update({ client: true });
      await table(tenant, 'role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await table(tenant, 'user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  }

  /** A client IT (co-managed seat) technician with a ticket of their own client on a board in their scope. */
  async function seatWorld() {
    const w = await world();
    await table(w.tenant, 'co_managed_entitlements').insert({
      tenant: w.tenant, source: 'hosted', source_reference: `sub_${randomUUID()}`, capacity: 10,
      verified_at: new Date(Date.now() - 86_400_000), valid_until: new Date(Date.now() + 86_400_000 * 365),
    });
    const arrangement = await createCoManagedSeatArrangement(db, {
      sponsorTenant: w.tenant, clientId: w.clientId, operationId: randomUUID(), seats: 2,
    });
    await setCoManagedSeatBoardScope(db, {
      sponsorTenant: w.tenant, arrangementId: arrangement.arrangement_id, boards: [{ boardId: w.boardId, canCreate: false }],
    });
    const technician = await user(w.tenant, OPERATOR);
    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(trx, { tenant: w.tenant, userId: technician }, CO_MANAGED_SEAT_RESOLVER_ID);
      await trx('co_managed_seat_assignments').insert({
        tenant: w.tenant, assignment_id: randomUUID(), arrangement_id: arrangement.arrangement_id,
        user_id: technician, state: 'active',
      });
    });
    const ticketId = await linked(w);
    actAs(w.tenant, technician);
    return { ...w, technician, ticketId };
  }

  describe('6: client IT technician', () => {
    // The seat ceiling grants no asset:update, so this path was closed before the ticket checks existed.
    it('is refused assigning an MSP user from the maintenance action', async () => {
      const w = await seatWorld();
      await refused(w.tenant, () => assign(w, w.other), { permissionError: 'Permission denied: Cannot update assets' });
    });

    it('is refused assigning an MSP user by the shared function, and may assign themselves', async () => {
      const w = await seatWorld();
      const run = (assigneeUserId: string) => db.transaction((trx) =>
        assignTicketToUser(trx, { tenant: w.tenant, user: session.user, ticketId: w.ticketId, assigneeUserId }));
      const before = await snapshot(w.tenant);
      await expect(run(w.other)).rejects.toMatchObject({ code: 'HUMAN_WORK_ASSIGNEE_INVALID', reason: 'seat_out_of_scope' });
      expect(await snapshot(w.tenant)).toEqual(before);
      await expect(run(w.technician)).resolves.toEqual({ previousAssigneeId: null, assigneeId: w.technician });
    });
  });

  describe('shared functions', () => {
    const authorize = (w: World, ticketId: string) => db.transaction((trx) =>
      authorizeTicketUpdate(trx, { tenant: w.tenant, user: session.user, ticketId }));
    const run = (w: World, ticketId: string, assigneeUserId: string | null) => db.transaction((trx) =>
      assignTicketToUser(trx, { tenant: w.tenant, user: session.user, ticketId, assigneeUserId }));

    async function rejected(w: World, promise: () => Promise<unknown>, error: string | Record<string, unknown>) {
      const before = await snapshot(w.tenant);
      if (typeof error === 'string') await expect(promise()).rejects.toThrow(error);
      else await expect(promise()).rejects.toMatchObject(error);
      expect(await snapshot(w.tenant)).toEqual(before);
    }

    it('2: conceals a hidden, missing or malformed ticket', async () => {
      const w = await world();
      const hidden = await ticket(w, { assigned_to: w.other });
      await hideOthersTickets(w);
      for (const id of [hidden, randomUUID(), 'not-a-ticket-id']) {
        await rejected(w, () => authorize(w, id), 'Ticket not found');
        await rejected(w, () => run(w, id, w.operator), 'Ticket not found');
      }
    });

    it('3: requires ticket:update', async () => {
      const w = await world(['ticket:read']);
      const visible = await ticket(w);
      await rejected(w, () => authorize(w, visible), 'Permission denied: Cannot update tickets');
      await rejected(w, () => run(w, visible, w.operator), 'Permission denied: Cannot update tickets');
    });

    it('5: applies the update rule to a readable ticket', async () => {
      const w = await world();
      const readOnly = await ticket(w, { assigned_to: w.other });
      await updateOwnTicketsOnly(w);
      await rejected(w, () => run(w, readOnly, w.operator), 'Ticket not found');
    });

    it('8: sets and clears, returning the previous and new assignee', async () => {
      const w = await world();
      const ticketId = await ticket(w, { assigned_to: w.other });
      await expect(run(w, ticketId, w.operator)).resolves.toEqual({ previousAssigneeId: w.other, assigneeId: w.operator });
      await expect(run(w, ticketId, null)).resolves.toEqual({ previousAssigneeId: w.operator, assigneeId: null });
    });

    it('10: refuses an inactive or client-portal assignee', async () => {
      const w = await world();
      const ticketId = await ticket(w);
      for (const assignee of [await user(w.tenant, [], { is_inactive: true }), await user(w.tenant, [], { user_type: 'client' })]) {
        await rejected(w, () => run(w, ticketId, assignee), { code: 'HUMAN_WORK_ASSIGNEE_INVALID' });
      }
    });

    it('refuses a locked bundled child', async () => {
      const w = await world();
      const master = await ticket(w);
      const child = await ticket(w, { master_ticket_id: master, assigned_to: w.other });
      await table(w.tenant, 'ticket_bundle_settings').insert({ tenant: w.tenant, master_ticket_id: master, mode: 'sync_updates' });
      for (const assignee of [w.operator, null]) {
        await rejected(w, () => run(w, child, assignee), { code: 'TICKET_BUNDLE_ASSIGNMENT_LOCKED' });
      }
    });

    it('refuses a client-portal principal who holds ticket:update', async () => {
      const w = await world();
      const portal = await user(w.tenant, [], { user_type: 'client' });
      await grantPortalPermissions(w.tenant, portal, ['ticket:read', 'ticket:update']);
      const ticketId = await ticket(w);
      actAs(w.tenant, portal, 'client');
      await rejected(w, () => authorize(w, ticketId), 'Permission denied: Cannot update tickets');
    });
  });
});
