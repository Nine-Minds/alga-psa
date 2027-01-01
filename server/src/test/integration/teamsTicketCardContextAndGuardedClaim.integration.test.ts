import { rm } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import {
  destroyTenantConnection,
  getUserWithRoles,
  runWithTenant,
  tenantDb,
} from '@alga-psa/db';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { loadChatTicketCardContext } from '@alga-psa/ee-microsoft-teams/lib';
import type { IUserWithRoles } from '@alga-psa/types';
import { updateTeamsTicketAssignee } from '@alga-psa/ee-microsoft-teams/lib/teams/teamsPsaData';
import {
  executeTeamsAction,
  resetTeamsActionIdempotencyCache,
} from '@alga-psa/ee-microsoft-teams/lib/teams/actions/teamsActionRegistry';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * T009 (F016, F017):
 * - loadChatTicketCardContext returns normalized ticket metadata, strictly board-scoped statuses,
 *   and authorized active internal technicians (filtering inactive, client, missing ticket:read,
 *   record-authorization-denied, and co-managed seat-scoped candidates).
 * - assign_ticket / updateTeamsTicketAssignee supports opt-in onlyIfUnassigned guarded claiming
 *   atomically under FOR UPDATE without mutating already-assigned tickets, preserves unguarded
 *   reassignment behavior, and records audit outcomes in teams_audit_events.
 */
const CARD_CONTEXT_TEST_DB = 'test_database_teams_card_context';

describe('T009: Teams chat ticket card context loader & guarded claim (integration)', () => {
  let db: Knex;
  let migrationsDir: string;
  let previousEdition: string | undefined;
  let previousDbNameServer: string | undefined;

  let tenant: string;
  let otherTenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let otherScoped: ReturnType<typeof tenantDb>;

  let clientA: string;
  let clientB: string;
  let contactA: string;
  let boardA: string;
  let boardB: string;
  let statusNewA: string;
  let statusInProgressA: string;
  let statusClosedA: string;
  let statusOtherBoard: string;
  let priorityHigh: string;

  let techAlphaId: string;
  let techBravoId: string;
  let techEmailOnlyId: string;
  let techNoReadId: string;
  let techRestrictedBoardId: string;
  let techInactiveId: string;
  let clientPortalUserId: string;
  let seatTechSameClientId: string;
  let seatTechOtherClientId: string;

  async function createRoleWithPermissions(
    conn: Knex,
    tenantId: string,
    roleName: string,
    permPairs: Array<[string, string]>
  ): Promise<string> {
    const t = tenantDb(conn, tenantId);
    const roleId = uuidv4();
    await t.table('roles').insert({
      tenant: tenantId,
      role_id: roleId,
      role_name: roleName,
      description: `Test role ${roleName}`,
    });

    for (const [resource, action] of permPairs) {
      let perm = (await t
        .table('permissions')
        .where({ resource, action })
        .first('permission_id')) as { permission_id?: string } | undefined;

      if (!perm?.permission_id) {
        const permissionId = uuidv4();
        await t.table('permissions').insert({
          tenant: tenantId,
          permission_id: permissionId,
          resource,
          action,
          description: `${resource}:${action}`,
        });
        perm = { permission_id: permissionId };
      }

      await t.table('role_permissions').insert({
        tenant: tenantId,
        role_id: roleId,
        permission_id: perm.permission_id,
      });
    }

    return roleId;
  }

  async function assignRole(conn: Knex, tenantId: string, userId: string, roleId: string): Promise<void> {
    await tenantDb(conn, tenantId).table('user_roles').insert({
      tenant: tenantId,
      user_id: userId,
      role_id: roleId,
    });
  }

  async function seedActiveTeamsIntegration(conn: Knex, tenantId: string): Promise<void> {
    await tenantDb(conn, tenantId).table('teams_integrations').insert({
      tenant: tenantId,
      install_status: 'active',
      enabled_capabilities: JSON.stringify(['personal_bot', 'message_extension', 'channel_bot']),
      notification_categories: JSON.stringify(['assignment']),
      allowed_actions: JSON.stringify(['assign_ticket', 'add_note', 'reply_to_contact']),
      app_id: 'teams-app-t009',
      package_metadata: JSON.stringify({ baseUrl: 'https://psa.example.test' }),
    });
  }

  async function createTicketRow(extra: Record<string, unknown> = {}): Promise<{ ticketId: string; ticketNumber: string }> {
    const ticketId = uuidv4();
    const ticketNumber = `T-${uuidv4().slice(0, 6).toUpperCase()}`;
    await scoped.table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: ticketNumber,
      title: 'Office VPN tunnel flapping',
      client_id: clientA,
      contact_name_id: contactA,
      board_id: boardA,
      status_id: statusNewA,
      priority_id: priorityHigh,
      ticket_origin: 'inbound_email',
      source: 'email',
      attributes: JSON.stringify({
        description: 'Branch office users lose VPN connectivity every ten minutes.',
      }),
      entered_by: techAlphaId,
      entered_at: new Date(),
      updated_at: new Date(),
      ...extra,
    });
    return { ticketId, ticketNumber };
  }

  beforeAll(async () => {
    previousEdition = process.env.EDITION;
    previousDbNameServer = process.env.DB_NAME_SERVER;
    process.env.EDITION = 'enterprise';

    migrationsDir = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName: CARD_CONTEXT_TEST_DB,
      migrationsDir,
    });
    process.env.DB_NAME_SERVER = CARD_CONTEXT_TEST_DB;
    await destroyTenantConnection();

    tenant = await createTenant(db, `TeamsCardContext ${uuidv4().slice(0, 6)}`);
    otherTenant = await createTenant(db, `TeamsCardContextOther ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(db, tenant);
    otherScoped = tenantDb(db, otherTenant);

    await seedActiveTeamsIntegration(db, tenant);

    clientA = await createClient(db, tenant, 'Northwind Traders');
    clientB = await createClient(db, tenant, 'Contoso Logistics');
    contactA = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactA,
      full_name: 'Jordan Customer',
      email: 'jordan@northwind.example',
      client_id: clientA,
    });

    const ticketReadUpdateRole = await createRoleWithPermissions(db, tenant, 'Teams Tech Role', [
      ['ticket', 'read'],
      ['ticket', 'update'],
    ]);
    const noTicketReadRole = await createRoleWithPermissions(db, tenant, 'No Ticket Read Role', [
      ['contact', 'read'],
    ]);

    techAlphaId = await createUser(db, tenant, {
      email: 'alpha@msp.example',
      first_name: 'Alice',
      last_name: 'Anderson',
      user_type: 'internal',
    });
    techBravoId = await createUser(db, tenant, {
      email: 'bravo@msp.example',
      first_name: 'Ben',
      last_name: 'Baker',
      user_type: 'internal',
    });
    techEmailOnlyId = await createUser(db, tenant, {
      email: 'carla.emailonly@msp.example',
      user_type: 'internal',
    });
    // createUser defaults empty names to "Test User"; clear them explicitly to exercise email fallback.
    await scoped.table('users')
      .where({ user_id: techEmailOnlyId })
      .update({ first_name: null, last_name: null });
    techNoReadId = await createUser(db, tenant, {
      email: 'noread@msp.example',
      first_name: 'Nora',
      last_name: 'NoRead',
      user_type: 'internal',
    });
    techRestrictedBoardId = await createUser(db, tenant, {
      email: 'restricted@msp.example',
      first_name: 'Riley',
      last_name: 'Restricted',
      user_type: 'internal',
    });
    techInactiveId = await createUser(db, tenant, {
      email: 'inactive@msp.example',
      first_name: 'Ian',
      last_name: 'Inactive',
      user_type: 'internal',
      is_inactive: true,
    });
    clientPortalUserId = await createUser(db, tenant, {
      email: 'jordan@northwind.example',
      first_name: 'Jordan',
      last_name: 'Customer',
      user_type: 'client',
      contact_id: contactA,
    });
    seatTechSameClientId = await createUser(db, tenant, {
      email: 'seat-same@northwind.example',
      first_name: 'Dana',
      last_name: 'SeatSame',
      user_type: 'internal',
    });
    seatTechOtherClientId = await createUser(db, tenant, {
      email: 'seat-other@contoso.example',
      first_name: 'Evan',
      last_name: 'SeatOther',
      user_type: 'internal',
    });

    await scoped.table('users')
      .whereIn('user_id', [seatTechSameClientId, seatTechOtherClientId])
      .update({ seat_reader: true });

    for (const userId of [
      techAlphaId,
      techBravoId,
      techEmailOnlyId,
      techRestrictedBoardId,
      techInactiveId,
      clientPortalUserId,
      seatTechSameClientId,
      seatTechOtherClientId,
    ]) {
      await assignRole(db, tenant, userId, ticketReadUpdateRole);
    }
    await assignRole(db, tenant, techNoReadId, noTicketReadRole);

    boardA = uuidv4();
    boardB = uuidv4();
    await scoped.table('boards').insert([
      { tenant, board_id: boardA, board_name: 'Service Desk', is_default: true },
      { tenant, board_id: boardB, board_name: 'Escalations', is_default: false },
    ]);

    statusNewA = uuidv4();
    statusInProgressA = uuidv4();
    statusClosedA = uuidv4();
    statusOtherBoard = uuidv4();
    await scoped.table('statuses').insert([
      {
        tenant,
        status_id: statusInProgressA,
        board_id: boardA,
        name: 'In Progress',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 2,
        is_default: false,
        is_closed: false,
        color: '#2563eb',
      },
      {
        tenant,
        status_id: statusNewA,
        board_id: boardA,
        name: 'New',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
        color: '#16a34a',
      },
      {
        tenant,
        status_id: statusClosedA,
        board_id: boardA,
        name: 'Resolved',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 3,
        is_default: false,
        is_closed: true,
        color: '#64748b',
      },
      {
        tenant,
        status_id: statusOtherBoard,
        board_id: boardB,
        name: 'Escalated Triage',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
        color: '#dc2626',
      },
    ]);

    // Seed another tenant's board & status to confirm tenant isolation.
    const otherBoardId = uuidv4();
    await otherScoped.table('boards').insert({
      tenant: otherTenant,
      board_id: otherBoardId,
      board_name: 'Other Tenant Board',
      is_default: true,
    });
    await otherScoped.table('statuses').insert({
      tenant: otherTenant,
      status_id: uuidv4(),
      board_id: otherBoardId,
      name: 'Other Tenant Status',
      status_type: 'ticket',
      item_type: 'ticket',
      order_number: 1,
      is_default: true,
      is_closed: false,
    });

    priorityHigh = uuidv4();
    await scoped.table('priorities').insert({
      tenant,
      priority_id: priorityHigh,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#ef4444',
      created_by: techAlphaId,
    });

    // Record-level authorization bundle narrowing techRestrictedBoardId to boardB only.
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await scoped.table('authorization_bundles').insert({
      tenant,
      bundle_id: bundleId,
      bundle_key: `teams-board-b-only-${bundleId.slice(0, 8)}`,
      name: 'Board B only',
      is_system: false,
      status: 'active',
    });
    await scoped.table('authorization_bundle_revisions').insert({
      tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await scoped.table('authorization_bundles').where({ bundle_id: bundleId }).update({
      published_revision_id: revisionId,
    });
    await scoped.table('authorization_bundle_rules').insert({
      tenant,
      bundle_id: bundleId,
      revision_id: revisionId,
      resource_type: 'ticket',
      action: 'read',
      template_key: 'selected_boards',
      effect: 'narrow',
      config: JSON.stringify({ selectedBoardIds: [boardB] }),
      position: 0,
    });
    await scoped.table('authorization_bundle_assignments').insert({
      tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: techRestrictedBoardId,
      status: 'active',
    });

    // Co-managed seat arrangements for Client A and Client B to test actorUser seat audience narrowing.
    const arrangementA = uuidv4();
    const arrangementB = uuidv4();
    await scoped.table('co_managed_seat_arrangements').insert([
      { tenant, arrangement_id: arrangementA, client_id: clientA, allocation_id: uuidv4(), state: 'active' },
      { tenant, arrangement_id: arrangementB, client_id: clientB, allocation_id: uuidv4(), state: 'active' },
    ]);
    await scoped.table('co_managed_seat_board_scopes').insert([
      { tenant, arrangement_id: arrangementA, board_id: boardA, can_create: false },
      { tenant, arrangement_id: arrangementB, board_id: boardA, can_create: false },
    ]);
    await db.transaction(async (trx) => {
      await retainBuiltinResolverSubject(trx, { tenant, userId: seatTechSameClientId }, CO_MANAGED_SEAT_RESOLVER_ID);
      await retainBuiltinResolverSubject(trx, { tenant, userId: seatTechOtherClientId }, CO_MANAGED_SEAT_RESOLVER_ID);
    });
    await scoped.table('co_managed_seat_assignments').insert([
      { tenant, assignment_id: uuidv4(), arrangement_id: arrangementA, user_id: seatTechSameClientId, state: 'active' },
      { tenant, assignment_id: uuidv4(), arrangement_id: arrangementB, user_id: seatTechOtherClientId, state: 'active' },
    ]);
  }, 900_000);

  afterAll(async () => {
    if (previousEdition === undefined) {
      delete process.env.EDITION;
    } else {
      process.env.EDITION = previousEdition;
    }
    if (previousDbNameServer === undefined) {
      delete process.env.DB_NAME_SERVER;
    } else {
      process.env.DB_NAME_SERVER = previousDbNameServer;
    }
    await destroyTenantConnection().catch(() => undefined);
    await db?.destroy().catch(() => undefined);
    if (migrationsDir) {
      await rm(migrationsDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    resetTeamsActionIdempotencyCache();
    await scoped.table('teams_audit_events').delete();
  });

  describe('loadChatTicketCardContext (F016)', () => {
    it('returns normalized ticket metadata, strictly board-scoped ordered statuses, and null for nonexistent or cross-tenant tickets', async () => {
      const { ticketId, ticketNumber } = await createTicketRow({
        assigned_to: null,
      });

      const context = await runWithTenant(tenant, () =>
        loadChatTicketCardContext({ tenantId: tenant, ticketId, knex: db })
      );

      expect(context).not.toBeNull();
      expect(context!.ticket).toMatchObject({
        ticketId,
        ticketNumber,
        title: 'Office VPN tunnel flapping',
        description: 'Branch office users lose VPN connectivity every ten minutes.',
        boardId: boardA,
        boardName: 'Service Desk',
        statusId: statusNewA,
        statusName: 'New',
        statusIsClosed: false,
        statusColor: '#16a34a',
        priorityId: priorityHigh,
        priorityName: 'High',
        priorityColor: '#ef4444',
        clientId: clientA,
        clientName: 'Northwind Traders',
        contactId: contactA,
        contactName: 'Jordan Customer',
        assignedTo: null,
        assignedToName: null,
        assignedTeamId: null,
        ticketOrigin: 'inbound_email',
        source: 'email',
        isUnassigned: true,
      });
      expect(context!.ticket.enteredAt).toEqual(expect.any(String));
      expect(context!.ticket.updatedAt).toEqual(expect.any(String));

      // Statuses strictly scoped to boardA, ordered by order_number asc, name asc.
      expect(context!.statuses).toEqual([
        {
          statusId: statusNewA,
          name: 'New',
          isClosed: false,
          isDefault: true,
          color: '#16a34a',
          orderNumber: 1,
        },
        {
          statusId: statusInProgressA,
          name: 'In Progress',
          isClosed: false,
          isDefault: false,
          color: '#2563eb',
          orderNumber: 2,
        },
        {
          statusId: statusClosedA,
          name: 'Resolved',
          isClosed: true,
          isDefault: false,
          color: '#64748b',
          orderNumber: 3,
        },
      ]);
      expect(context!.statuses.some((s) => s.statusId === statusOtherBoard)).toBe(false);

      // Returns null for nonexistent ticket or cross-tenant lookup.
      await expect(
        runWithTenant(tenant, () =>
          loadChatTicketCardContext({ tenantId: tenant, ticketId: uuidv4(), knex: db })
        )
      ).resolves.toBeNull();
      await expect(
        runWithTenant(otherTenant, () =>
          loadChatTicketCardContext({ tenantId: otherTenant, ticketId, knex: db })
        )
      ).resolves.toBeNull();
    });

    it('returns empty statuses when ticket.board_id is null without leaking any board statuses', async () => {
      const { ticketId } = await createTicketRow({
        board_id: null,
        status_id: null,
      });

      const context = await runWithTenant(tenant, () =>
        loadChatTicketCardContext({ tenantId: tenant, ticketId, knex: db })
      );

      expect(context).not.toBeNull();
      expect(context!.ticket.boardId).toBeNull();
      expect(context!.statuses).toEqual([]);
    });

    it('filters assignableTechnicians to active internal users authorized via RBAC and record authorization, and applies actorUser seat scope', async () => {
      const { ticketId } = await createTicketRow({
        assigned_to: techAlphaId,
      });

      const unrestrictedContext = await runWithTenant(tenant, () =>
        loadChatTicketCardContext({ tenantId: tenant, ticketId, knex: db })
      );

      expect(unrestrictedContext).not.toBeNull();
      expect(unrestrictedContext!.ticket.isUnassigned).toBe(false);
      expect(unrestrictedContext!.ticket.assignedTo).toBe(techAlphaId);
      expect(unrestrictedContext!.ticket.assignedToName).toBe('Alice Anderson');

      const techIds = unrestrictedContext!.assignableTechnicians.map((t) => t.userId);
      // Included: active internal techs with ticket:read + boardA record access
      expect(techIds).toContain(techAlphaId);
      expect(techIds).toContain(techBravoId);
      expect(techIds).toContain(techEmailOnlyId);

      // Excluded: inactive user, client portal user, user missing ticket:read, user restricted to boardB
      expect(techIds).not.toContain(techInactiveId);
      expect(techIds).not.toContain(clientPortalUserId);
      expect(techIds).not.toContain(techNoReadId);
      expect(techIds).not.toContain(techRestrictedBoardId);

      // Clean displayName formatting (full name or email fallback, never raw UUIDs) & alphabetical ordering
      const emailOnlyTech = unrestrictedContext!.assignableTechnicians.find((t) => t.userId === techEmailOnlyId);
      expect(emailOnlyTech).toEqual({
        userId: techEmailOnlyId,
        displayName: 'carla.emailonly@msp.example',
        email: 'carla.emailonly@msp.example',
      });
      const displayNames = unrestrictedContext!.assignableTechnicians.map((t) => t.displayName);
      expect(displayNames).toEqual(
        [...displayNames].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      );

      // When actorUser is a co-managed seat technician for Client A, assignableTechnicians is narrowed to Client A's seat technicians.
      const seatActor = await runWithTenant(tenant, () => getUserWithRoles(seatTechSameClientId, tenant));
      expect(seatActor).not.toBeNull();
      const seatScopedContext = await runWithTenant(tenant, () =>
        loadChatTicketCardContext({
          tenantId: tenant,
          ticketId,
          actorUser: seatActor,
          knex: db,
        })
      );

      expect(seatScopedContext).not.toBeNull();
      expect(seatScopedContext!.assignableTechnicians.map((t) => t.userId)).toEqual([seatTechSameClientId]);
    });
  });

  describe('assign_ticket & updateTeamsTicketAssignee guarded claim (F017)', () => {
    it('preserves unguarded assign_ticket behavior on unassigned and already-assigned tickets and records audit events', async () => {
      const { ticketId, ticketNumber } = await createTicketRow({ assigned_to: null });
      const actorAlpha = (await runWithTenant(tenant, () => getUserWithRoles(techAlphaId, tenant)))!;

      // 1. Unguarded assign on unassigned ticket -> wasUnassigned: true
      const firstResult = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: tenant,
        user: actorAlpha,
        target: { entityType: 'ticket', ticketId },
        input: { assigneeId: techAlphaId },
      });

      expect(firstResult).toMatchObject({
        success: true,
        wasUnassigned: true,
        summary: {
          title: 'Ticket assigned',
          text: `Ticket ${ticketNumber} was reassigned successfully.`,
        },
      });

      let ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(techAlphaId);

      // 2. Unguarded reassign on already-assigned ticket -> succeeds with wasUnassigned: false
      const secondResult = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: tenant,
        user: actorAlpha,
        target: { entityType: 'ticket', ticketId },
        input: { assigneeId: techBravoId },
      });

      expect(secondResult).toMatchObject({
        success: true,
        wasUnassigned: false,
        summary: {
          title: 'Ticket assigned',
          text: `Ticket ${ticketNumber} was reassigned successfully.`,
        },
      });

      ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(techBravoId);

      const audits = await scoped
        .table('teams_audit_events')
        .where({ action_id: 'assign_ticket', target_id: ticketId })
        .orderBy('created_at', 'asc');
      expect(audits).toHaveLength(2);
      expect(audits.every((row: any) => row.result_status === 'success' && row.error_code === null)).toBe(true);

      // Each assignment stamps the ticket, so each leaves exactly one timeline entry naming the actor.
      const timeline = await scoped
        .table('ticket_audit_logs')
        .where({ ticket_id: ticketId })
        .orderBy('created_at', 'asc');
      expect(timeline.map((row: any) => row.event_type)).toEqual(['TICKET_ASSIGNED', 'TICKET_ASSIGNED']);
      expect(timeline.map((row: any) => row.changes.assigned_to.new)).toEqual([techAlphaId, techBravoId]);
      expect(timeline.every((row: any) => row.actor_user_id === techAlphaId && row.actor_type === 'user')).toBe(true);
      const stamped = await scoped.table('tickets').where({ ticket_id: ticketId }).first('updated_at');
      expect(Math.abs(new Date(stamped.updated_at).getTime() - new Date(timeline[1].occurred_at).getTime())).toBeLessThan(5000);
    });

    it('claims an unassigned ticket with onlyIfUnassigned: true and refuses to overwrite an already-assigned ticket without mutating data or adding a note', async () => {
      const { ticketId, ticketNumber } = await createTicketRow({ assigned_to: null });
      const actorAlpha = (await runWithTenant(tenant, () => getUserWithRoles(techAlphaId, tenant)))!;
      const actorBravo = (await runWithTenant(tenant, () => getUserWithRoles(techBravoId, tenant)))!;

      // 1. Guarded claim succeeds on unassigned ticket
      const claimResult = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: tenant,
        user: actorAlpha,
        target: { entityType: 'ticket', ticketId },
        input: {
          assigneeId: techAlphaId,
          onlyIfUnassigned: true,
          note: 'Claimed by Alice',
        },
      });

      expect(claimResult).toMatchObject({
        success: true,
        wasUnassigned: true,
        summary: {
          title: 'Ticket assigned',
          text: `Ticket ${ticketNumber} was reassigned successfully.`,
        },
      });

      let ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(techAlphaId);

      let comments = await scoped.table('comments').where({ ticket_id: ticketId });
      expect(comments).toHaveLength(1);
      expect(comments[0].note).toBe('Claimed by Alice');

      // 2. Second guarded claim by Ben fails cleanly with already_assigned without modifying ticket or adding a note
      const conflictResult = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: tenant,
        user: actorBravo,
        target: { entityType: 'ticket', ticketId },
        input: {
          assigneeId: techBravoId,
          onlyIfUnassigned: true,
          note: 'Ben should not append this note',
        },
      });

      expect(conflictResult).toMatchObject({
        success: false,
        actionId: 'assign_ticket',
        error: {
          code: 'already_assigned',
          message: `Ticket ${ticketNumber} is already assigned to Alice Anderson.`,
          retryable: false,
        },
      });
      if (!conflictResult.success) {
        expect(conflictResult.error.message).not.toContain(techAlphaId);
      }

      ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(techAlphaId);

      comments = await scoped.table('comments').where({ ticket_id: ticketId });
      expect(comments).toHaveLength(1);

      // Direct updateTeamsTicketAssignee call returns structured non-mutating conflict metadata
      const directResult = await runWithTenant(tenant, () =>
        updateTeamsTicketAssignee({
          ticketId,
          tenantId: tenant,
          assigneeId: techBravoId,
          actorUserId: techBravoId,
          user: { user_id: techBravoId, tenant, user_type: 'internal' } as IUserWithRoles,
          onlyIfUnassigned: true,
        })
      );
      expect(directResult).toEqual({
        updated: false,
        wasUnassigned: false,
        previousAssigneeId: techAlphaId,
        previousAssigneeName: 'Alice Anderson',
        currentAssigneeId: techAlphaId,
        currentAssigneeName: 'Alice Anderson',
      });

      // Verify both success and conflict were recorded in teams_audit_events
      const audits = await scoped
        .table('teams_audit_events')
        .where({ action_id: 'assign_ticket', target_id: ticketId })
        .orderBy('created_at', 'asc');
      expect(audits).toHaveLength(2);
      expect(audits[0]).toMatchObject({
        actor_user_id: techAlphaId,
        result_status: 'success',
        error_code: null,
      });
      expect(audits[1]).toMatchObject({
        actor_user_id: techBravoId,
        result_status: 'failure',
        error_code: 'already_assigned',
      });
      expect(audits[0].payload_hash).toBeTruthy();
      expect(audits[1].payload_hash).toBeTruthy();
      expect(audits[0].payload_hash).not.toBe(audits[1].payload_hash);
    });

    it('serializes concurrent guarded claims under FOR UPDATE so exactly one user wins and the other gets already_assigned', async () => {
      const { ticketId } = await createTicketRow({ assigned_to: null });
      const actorAlpha = (await runWithTenant(tenant, () => getUserWithRoles(techAlphaId, tenant)))!;
      const actorBravo = (await runWithTenant(tenant, () => getUserWithRoles(techBravoId, tenant)))!;

      const [resultAlpha, resultBravo] = await Promise.all([
        executeTeamsAction({
          actionId: 'assign_ticket',
          surface: 'bot',
          tenantId: tenant,
          user: actorAlpha,
          target: { entityType: 'ticket', ticketId },
          input: { assigneeId: techAlphaId, onlyIfUnassigned: true },
        }),
        executeTeamsAction({
          actionId: 'assign_ticket',
          surface: 'bot',
          tenantId: tenant,
          user: actorBravo,
          target: { entityType: 'ticket', ticketId },
          input: { assigneeId: techBravoId, onlyIfUnassigned: true },
        }),
      ]);

      const outcomes = [
        { userId: techAlphaId, name: 'Alice Anderson', result: resultAlpha },
        { userId: techBravoId, name: 'Ben Baker', result: resultBravo },
      ];
      const winners = outcomes.filter((o) => o.result.success);
      const losers = outcomes.filter((o) => !o.result.success);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);

      const winner = winners[0];
      const loser = losers[0];
      expect(winner.result).toMatchObject({
        success: true,
        wasUnassigned: true,
      });
      expect(loser.result).toMatchObject({
        success: false,
        error: {
          code: 'already_assigned',
          retryable: false,
        },
      });
      if (!loser.result.success) {
        expect(loser.result.error.message).toContain(winner.name);
        expect(loser.result.error.message).not.toContain(winner.userId);
      }

      const ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(winner.userId);

      const audits = await scoped
        .table('teams_audit_events')
        .where({ action_id: 'assign_ticket', target_id: ticketId });
      expect(audits).toHaveLength(2);
      expect(audits.filter((row: any) => row.result_status === 'success')).toHaveLength(1);
      expect(
        audits.filter((row: any) => row.result_status === 'failure' && row.error_code === 'already_assigned')
      ).toHaveLength(1);
    });
  });
});
