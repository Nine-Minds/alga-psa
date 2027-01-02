/**
 * T008 (plan 2026-12-07-board-notifications-teams-channel-routing, F015):
 * Teams `change_status` ticket mutation action against real PostgreSQL.
 *
 * Exercises the real teamsActionRegistry choke point, updateTeamsTicketStatus,
 * teams_integrations allowed_actions, RBAC (hasPermission), per-record
 * authorizeTicketRecordAccess (authorization bundles), board-scoped status
 * validation, board_close_rules (enforceTicketCloseRules), after-commit
 * TICKET_STATUS_CHANGED event publication, and teams_audit_events persistence
 * under the real teams_audit_events_action_id_check constraint.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import {
  executeTeamsAction,
  resetTeamsActionIdempotencyCache,
} from '../../../../ee/server/src/lib/teams/actions/teamsActionRegistry';

const { publishWorkflowEventMock } = vi.hoisted(() => ({
  publishWorkflowEventMock: vi.fn(),
}));

let testDb: Knex;
let testTenant: string;
let mergedMigrationsDir: string | null = null;
let originalEdition: string | undefined;
let originalPublicEdition: string | undefined;

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis unavailable in Teams change_status integration tests');
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenant?: string) => ({ knex: testDb, tenant: tenant || testTenant }),
    getConnection: async () => testDb,
  };
});

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => testDb,
}));

vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/event-bus/publishers')>();
  return {
    ...actual,
    publishWorkflowEvent: publishWorkflowEventMock,
  };
});

const repoRoot = path.resolve(__dirname, '../../../..');
const serverDir = path.join(repoRoot, 'server');
const ceMigrationsDir = path.join(serverDir, 'migrations');
const eeMigrationsDir = path.join(repoRoot, 'ee', 'server', 'migrations');

async function prepareMergedMigrationsDir(): Promise<string> {
  if (process.env.TEST_MIGRATIONS_DIR) {
    return process.env.TEST_MIGRATIONS_DIR;
  }

  const targetDir = path.join(serverDir, `.ee-test-migrations-${process.pid}-${Date.now()}`);
  await fs.mkdir(targetDir, { recursive: true });
  await fs.cp(ceMigrationsDir, targetDir, { recursive: true, force: true });
  await fs.cp(eeMigrationsDir, targetDir, { recursive: true, force: true });
  mergedMigrationsDir = targetDir;
  return targetDir;
}

function t(table: string) {
  return tenantDb(testDb, testTenant).table(table);
}

function buildUser(userId: string): IUserWithRoles {
  return {
    user_id: userId,
    tenant: testTenant,
    user_type: 'internal',
    first_name: 'Teams',
    last_name: 'Tech',
    email: `tech-${userId.slice(0, 8)}@example.test`,
    roles: [],
    permissions: [],
  } as IUserWithRoles;
}

async function seedInternalUser(userId: string, withTicketUpdatePermission: boolean): Promise<IUserWithRoles> {
  const now = new Date();
  await t('users').insert({
    tenant: testTenant,
    user_id: userId,
    username: `teams-user-${userId.slice(0, 8)}`,
    hashed_password: 'unused',
    user_type: 'internal',
    first_name: 'Teams',
    last_name: 'Tech',
    email: `tech-${userId.slice(0, 8)}@example.test`,
    created_at: now,
    updated_at: now,
  });

  if (withTicketUpdatePermission) {
    const roleId = uuidv4();
    await t('roles').insert({
      tenant: testTenant,
      role_id: roleId,
      role_name: `Teams Ticket Editor ${roleId.slice(0, 8)}`,
      description: 'Grants ticket:update and ticket:read',
      msp: true,
      client: false,
      created_at: now,
      updated_at: now,
    });

    for (const action of ['read', 'update']) {
      const existing = await t('permissions')
        .where({ resource: 'ticket', action })
        .first<{ permission_id: string }>('permission_id');
      const permissionId = existing?.permission_id ?? uuidv4();
      if (!existing) {
        await t('permissions').insert({
          tenant: testTenant,
          permission_id: permissionId,
          resource: 'ticket',
          action,
          msp: true,
          client: false,
          created_at: now,
        });
      }
      await t('role_permissions').insert({
        tenant: testTenant,
        role_id: roleId,
        permission_id: permissionId,
        created_at: now,
      });
    }

    await t('user_roles').insert({
      tenant: testTenant,
      user_id: userId,
      role_id: roleId,
      created_at: now,
    });
  }

  return buildUser(userId);
}

describe('Teams change_status action (T008 DB integration)', () => {
  let authorizedUser: IUserWithRoles;
  let unauthorizedUser: IUserWithRoles;
  let recordRestrictedUser: IUserWithRoles;
  let clientId: string;
  let boardAId: string;
  let boardBId: string;
  let boardAOpenStatusId: string;
  let boardAInProgressStatusId: string;
  let boardAClosedStatusId: string;
  let boardBOpenStatusId: string;

  beforeAll(async () => {
    originalEdition = process.env.EDITION;
    originalPublicEdition = process.env.NEXT_PUBLIC_EDITION;
    process.env.EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';

    wireLocalTestDbEnv();
    const migrationsDir = await prepareMergedMigrationsDir();
    testDb = await createTestDbConnection({
      databaseName: 'test_database_teams_change_status',
      migrationsDir,
      runSeeds: false,
    });

    // Verify our EE migrations installed and validated the widened audit CHECK constraint.
    const constraintResult = await testDb.raw(
      `SELECT convalidated, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conrelid = 'public.teams_audit_events'::regclass
         AND conname = 'teams_audit_events_action_id_check'`
    );
    expect(constraintResult.rows[0]?.convalidated).toBe(true);
    expect(constraintResult.rows[0]?.def).toContain("'change_status'");

    testTenant = uuidv4();
    const now = new Date();
    await tenantDb(testDb, testTenant)
      .unscoped('tenants', 'T008 Teams change_status integration test creates an isolated tenant')
      .insert({
        tenant: testTenant,
        client_name: 'Teams Change Status Test Tenant',
        email: 'teams-change-status@example.test',
        created_at: now,
        updated_at: now,
      });

    authorizedUser = await seedInternalUser(uuidv4(), true);
    unauthorizedUser = await seedInternalUser(uuidv4(), false);
    recordRestrictedUser = await seedInternalUser(uuidv4(), true);

    // Restrict recordRestrictedUser via a real published authorization bundle so they
    // hold ticket:update RBAC but can only read/update tickets assigned to them.
    const bundle = await createAuthorizationBundle(testDb, {
      tenant: testTenant,
      name: `Assigned Only Bundle ${uuidv4().slice(0, 8)}`,
      actorUserId: authorizedUser.user_id,
    });
    await upsertBundleRule(testDb, {
      tenant: testTenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: 'assigned',
      config: {},
      actorUserId: authorizedUser.user_id,
    });
    await upsertBundleRule(testDb, {
      tenant: testTenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'ticket',
      action: 'update',
      templateKey: 'assigned',
      config: {},
      actorUserId: authorizedUser.user_id,
    });
    await publishBundleRevision(testDb as any, {
      tenant: testTenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: authorizedUser.user_id,
    });
    await createBundleAssignment(testDb, {
      tenant: testTenant,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: recordRestrictedUser.user_id,
      actorUserId: authorizedUser.user_id,
    });

    clientId = uuidv4();
    await t('clients').insert({
      tenant: testTenant,
      client_id: clientId,
      client_name: 'Acme Support Client',
      is_inactive: false,
      created_at: now,
      updated_at: now,
    });

    boardAId = uuidv4();
    boardBId = uuidv4();
    await t('boards').insert([
      {
        tenant: testTenant,
        board_id: boardAId,
        board_name: 'Support Board A',
        is_default: true,
        is_inactive: false,
      },
      {
        tenant: testTenant,
        board_id: boardBId,
        board_name: 'Escalation Board B',
        is_default: false,
        is_inactive: false,
      },
    ]);

    boardAOpenStatusId = uuidv4();
    boardAInProgressStatusId = uuidv4();
    boardAClosedStatusId = uuidv4();
    boardBOpenStatusId = uuidv4();
    await t('statuses').insert([
      {
        tenant: testTenant,
        status_id: boardAOpenStatusId,
        name: 'New',
        status_type: 'ticket',
        board_id: boardAId,
        is_closed: false,
        is_default: true,
        order_number: 1,
        created_at: now,
      },
      {
        tenant: testTenant,
        status_id: boardAInProgressStatusId,
        name: 'In Progress',
        status_type: 'ticket',
        board_id: boardAId,
        is_closed: false,
        is_default: false,
        order_number: 2,
        created_at: now,
      },
      {
        tenant: testTenant,
        status_id: boardAClosedStatusId,
        name: 'Closed',
        status_type: 'ticket',
        board_id: boardAId,
        is_closed: true,
        is_default: false,
        order_number: 3,
        created_at: now,
      },
      {
        tenant: testTenant,
        status_id: boardBOpenStatusId,
        name: 'Board B Open',
        status_type: 'ticket',
        board_id: boardBId,
        is_closed: false,
        is_default: true,
        order_number: 1,
        created_at: now,
      },
    ]);

    await t('teams_integrations').insert({
      tenant: testTenant,
      selected_profile_id: null,
      install_status: 'active',
      enabled_capabilities: JSON.stringify(['personal_bot', 'channel_bot', 'message_extension']),
      notification_categories: JSON.stringify(['assignment', 'customer_reply']),
      allowed_actions: JSON.stringify(['assign_ticket', 'change_status', 'add_note', 'reply_to_contact']),
      app_id: 'teams-app-t008',
      package_metadata: JSON.stringify({ baseUrl: 'https://psa.example.test' }),
      created_by: authorizedUser.user_id,
      updated_by: authorizedUser.user_id,
      created_at: now,
      updated_at: now,
    });
  }, 180_000);

  beforeEach(async () => {
    resetTeamsActionIdempotencyCache();
    publishWorkflowEventMock.mockReset();
    publishWorkflowEventMock.mockResolvedValue(undefined);

    await t('board_close_rules').delete();
    await t('teams_audit_events').delete();
    await t('teams_integrations').update({
      install_status: 'active',
      enabled_capabilities: JSON.stringify(['personal_bot', 'channel_bot', 'message_extension']),
      allowed_actions: JSON.stringify(['assign_ticket', 'change_status', 'add_note', 'reply_to_contact']),
    });
  });

  afterEach(async () => {
    await t('comments').delete();
    await t('comment_threads').delete();
    await t('ticket_audit_logs').delete();
    await t('tickets').delete();
  });

  afterAll(async () => {
    if (originalEdition === undefined) {
      delete process.env.EDITION;
    } else {
      process.env.EDITION = originalEdition;
    }
    if (originalPublicEdition === undefined) {
      delete process.env.NEXT_PUBLIC_EDITION;
    } else {
      process.env.NEXT_PUBLIC_EDITION = originalPublicEdition;
    }

    if (testDb && testTenant) {
      await t('teams_audit_events').delete().catch(() => undefined);
      await t('teams_integrations').delete().catch(() => undefined);
      await t('board_close_rules').delete().catch(() => undefined);
      await t('comments').delete().catch(() => undefined);
      await t('comment_threads').delete().catch(() => undefined);
      await t('ticket_audit_logs').delete().catch(() => undefined);
      await t('tickets').delete().catch(() => undefined);
      await t('statuses').delete().catch(() => undefined);
      await t('boards').delete().catch(() => undefined);
      await t('clients').delete().catch(() => undefined);
      await t('authorization_bundle_assignments').delete().catch(() => undefined);
      await t('authorization_bundles').update({ published_revision_id: null }).catch(() => undefined);
      await t('authorization_bundle_rules').delete().catch(() => undefined);
      await t('authorization_bundle_revisions').delete().catch(() => undefined);
      await t('authorization_bundles').delete().catch(() => undefined);
      await t('user_roles').delete().catch(() => undefined);
      await t('role_permissions').delete().catch(() => undefined);
      await t('roles').delete().catch(() => undefined);
      await t('permissions').delete().catch(() => undefined);
      await t('users').delete().catch(() => undefined);
      await tenantDb(testDb, testTenant)
        .unscoped('tenants', 'T008 Teams change_status integration test cleans up tenant')
        .where({ tenant: testTenant })
        .delete()
        .catch(() => undefined);
    }

    await testDb?.destroy().catch(() => undefined);

    if (mergedMigrationsDir) {
      await fs.rm(mergedMigrationsDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  async function seedTicket(overrides: Record<string, unknown> = {}): Promise<string> {
    const ticketId = uuidv4();
    const now = new Date();
    await t('tickets').insert({
      tenant: testTenant,
      ticket_id: ticketId,
      ticket_number: `T008-${ticketId.slice(0, 8)}`,
      title: 'VPN disconnect on remote laptop',
      client_id: clientId,
      board_id: boardAId,
      status_id: boardAOpenStatusId,
      is_closed: false,
      entered_by: authorizedUser.user_id,
      assigned_to: authorizedUser.user_id,
      response_state: 'awaiting_internal',
      entered_at: now,
      updated_at: now,
      ...overrides,
    });
    return ticketId;
  }

  it('create_ticket_from_message shares the ticket with the client’s default contact group', async () => {
    const [groupId, priorityId, permissionId] = [uuidv4(), uuidv4(), uuidv4()];
    await t('client_portal_visibility_groups').insert({ tenant: testTenant, group_id: groupId, client_id: clientId, name: 'Approvers', is_client_default: true });
    await t('priorities').insert({
      tenant: testTenant, priority_id: priorityId, priority_name: 'Medium', item_type: 'ticket', order_number: 1, color: '#ccc', created_by: authorizedUser.user_id,
    });
    await t('permissions').insert({ tenant: testTenant, permission_id: permissionId, resource: 'ticket', action: 'create', msp: true, client: false });
    const { role_id } = await t('user_roles').where({ user_id: authorizedUser.user_id }).first('role_id');
    await t('role_permissions').insert({ tenant: testTenant, role_id, permission_id: permissionId });
    await t('teams_integrations').update({ allowed_actions: JSON.stringify(['create_ticket_from_message']) });

    const result = await executeTeamsAction({
      actionId: 'create_ticket_from_message', surface: 'message_extension', tenantId: testTenant, user: authorizedUser, idempotencyKey: uuidv4(),
      input: { title: 'From Teams', description: 'Help', boardId: boardAId, statusId: boardAOpenStatusId, clientId },
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await t('tickets').where({ title: 'From Teams' }).first('contact_group_id')).toEqual({ contact_group_id: groupId });

    await t('ticket_audit_logs').delete();
    await t('tickets').delete();
    await t('client_portal_visibility_groups').delete();
    await t('priorities').delete();
  });

  it('updates tickets.status_id, closure fields, publishes TICKET_STATUS_CHANGED after commit, and records a success audit row for valid board transitions', async () => {
    const ticketId = await seedTicket();

    // 1. Open -> Open transition
    const openToInProgress = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      microsoftUserId: 'aad-user-1',
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAInProgressStatusId },
    });

    expect(openToInProgress.success).toBe(true);
    if (openToInProgress.success) {
      expect(openToInProgress.summary.title).toBe('Ticket status updated');
      expect(openToInProgress.summary.text).toContain('In Progress');
    }

    const updatedOpenRow = await t('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'closed_at', 'closed_by', 'response_state');
    expect(updatedOpenRow).toMatchObject({
      status_id: boardAInProgressStatusId,
      is_closed: false,
      closed_at: null,
      closed_by: null,
      response_state: 'awaiting_internal',
    });

    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_STATUS_CHANGED',
        payload: expect.objectContaining({
          ticketId,
          previousStatusId: boardAOpenStatusId,
          newStatusId: boardAInProgressStatusId,
        }),
      })
    );

    const openAuditRows = await t('teams_audit_events').where({ action_id: 'change_status' });
    expect(openAuditRows).toHaveLength(1);
    expect(openAuditRows[0]).toMatchObject({
      action_id: 'change_status',
      result_status: 'success',
      error_code: null,
      target_type: 'ticket',
      target_id: ticketId,
      actor_user_id: authorizedUser.user_id,
      microsoft_user_id: 'aad-user-1',
    });

    // 2. Open -> Closed transition sets closed_at/closed_by and clears response_state
    publishWorkflowEventMock.mockClear();
    const closeResult = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAClosedStatusId },
    });
    expect(closeResult.success).toBe(true);

    const closedRow = await t('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'closed_at', 'closed_by', 'response_state');
    expect(closedRow.status_id).toBe(boardAClosedStatusId);
    expect(closedRow.is_closed).toBe(true);
    expect(closedRow.closed_at).toBeTruthy();
    expect(closedRow.closed_by).toBe(authorizedUser.user_id);
    expect(closedRow.response_state).toBeNull();
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_STATUS_CHANGED',
        payload: expect.objectContaining({
          ticketId,
          previousStatusId: boardAInProgressStatusId,
          newStatusId: boardAClosedStatusId,
        }),
      })
    );

    // 3. Closed -> Open transition clears closed_at/closed_by and publishes TICKET_REOPENED
    publishWorkflowEventMock.mockClear();
    const reopenResult = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAOpenStatusId },
    });
    expect(reopenResult.success).toBe(true);

    const reopenedRow = await t('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'closed_at', 'closed_by');
    expect(reopenedRow).toMatchObject({
      status_id: boardAOpenStatusId,
      is_closed: false,
      closed_at: null,
      closed_by: null,
    });
    expect(publishWorkflowEventMock.mock.calls.map(([arg]) => arg.eventType)).toEqual(
      expect.arrayContaining(['TICKET_STATUS_CHANGED', 'TICKET_REOPENED'])
    );
    // Every status write stamps the ticket and leaves exactly one timeline entry.
    const timeline = await t('ticket_audit_logs').where({ ticket_id: ticketId }).orderBy('created_at', 'asc');
    expect(timeline.map((row: any) => row.event_type)).toEqual(['TICKET_STATUS_CHANGED', 'TICKET_CLOSED', 'TICKET_REOPENED']);
    expect(timeline.every((row: any) => row.actor_user_id === authorizedUser.user_id)).toBe(true);
  });

  it('rejects a cross-board statusId with validation_error, leaves tickets.status_id unchanged, publishes no event, and audits failure', async () => {
    const ticketId = await seedTicket();

    const result = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardBOpenStatusId },
    });

    expect(result).toMatchObject({
      success: false,
      actionId: 'change_status',
      error: {
        code: 'validation_error',
        fieldErrors: {
          statusId: expect.stringMatching(/board/i),
        },
      },
    });

    const row = await t('tickets').where({ ticket_id: ticketId }).first('status_id', 'is_closed');
    expect(row).toMatchObject({ status_id: boardAOpenStatusId, is_closed: false });
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();

    const auditRows = await t('teams_audit_events').where({ action_id: 'change_status' });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action_id: 'change_status',
      result_status: 'failure',
      error_code: 'validation_error',
      target_type: 'ticket',
      target_id: ticketId,
    });
  });

  it('rejects callers lacking ticket:update RBAC with forbidden, leaves tickets.status_id unchanged, publishes no event, and audits failure', async () => {
    const ticketId = await seedTicket();

    const result = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: unauthorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAInProgressStatusId },
    });

    expect(result).toMatchObject({
      success: false,
      actionId: 'change_status',
      error: {
        code: 'forbidden',
      },
    });

    const row = await t('tickets').where({ ticket_id: ticketId }).first('status_id');
    expect(row.status_id).toBe(boardAOpenStatusId);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();

    const auditRows = await t('teams_audit_events').where({ action_id: 'change_status' });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action_id: 'change_status',
      result_status: 'failure',
      error_code: 'forbidden',
      actor_user_id: unauthorizedUser.user_id,
    });
  });

  it('rejects callers denied by authorizeTicketRecordAccess with forbidden, leaves tickets.status_id unchanged, publishes no event, and audits failure', async () => {
    // Ticket is assigned to authorizedUser, so recordRestrictedUser (assigned-only bundle) cannot update it.
    const ticketId = await seedTicket({ assigned_to: authorizedUser.user_id });

    const result = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: recordRestrictedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAInProgressStatusId },
    });

    expect(result).toMatchObject({
      success: false,
      actionId: 'change_status',
      error: {
        code: 'forbidden',
      },
    });

    const row = await t('tickets').where({ ticket_id: ticketId }).first('status_id');
    expect(row.status_id).toBe(boardAOpenStatusId);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();

    const auditRows = await t('teams_audit_events').where({ action_id: 'change_status' });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action_id: 'change_status',
      result_status: 'failure',
      error_code: 'forbidden',
      actor_user_id: recordRestrictedUser.user_id,
      target_type: 'ticket',
      target_id: ticketId,
    });
  });

  it('rejects change_status when excluded from tenant allowed_actions with capability_disabled, leaves tickets.status_id unchanged, publishes no event, and audits failure', async () => {
    const ticketId = await seedTicket();
    await t('teams_integrations').update({
      allowed_actions: JSON.stringify(['assign_ticket', 'add_note']),
    });

    const result = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAInProgressStatusId },
    });

    expect(result).toMatchObject({
      success: false,
      actionId: 'change_status',
      error: {
        code: 'capability_disabled',
      },
    });

    const row = await t('tickets').where({ ticket_id: ticketId }).first('status_id');
    expect(row.status_id).toBe(boardAOpenStatusId);
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();

    const auditRows = await t('teams_audit_events').where({ action_id: 'change_status' });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action_id: 'change_status',
      result_status: 'failure',
      error_code: 'capability_disabled',
    });
  });

  it('enforces board_close_rules on open->closed transitions, rejecting unmet rules without mutation and succeeding once satisfied', async () => {
    const ticketId = await seedTicket();
    await t('board_close_rules').insert({
      tenant: testTenant,
      board_id: boardAId,
      require_resolution_comment: true,
      require_time_entry: false,
      require_checklist_complete: false,
      require_no_open_children: false,
      required_fields: JSON.stringify([]),
      is_enabled: true,
    });

    // Unmet close rule must fail cleanly with zero DB mutations and no event.
    const blocked = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAClosedStatusId },
    });

    expect(blocked).toMatchObject({
      success: false,
      actionId: 'change_status',
      error: {
        code: 'validation_error',
        message: expect.stringMatching(/resolution comment/i),
        fieldErrors: {
          statusId: expect.stringMatching(/resolution comment/i),
        },
      },
    });

    const unchangedRow = await t('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'closed_at', 'closed_by');
    expect(unchangedRow).toMatchObject({
      status_id: boardAOpenStatusId,
      is_closed: false,
      closed_at: null,
      closed_by: null,
    });
    expect(publishWorkflowEventMock).not.toHaveBeenCalled();

    const failedAuditRows = await t('teams_audit_events').where({ action_id: 'change_status' });
    expect(failedAuditRows).toHaveLength(1);
    expect(failedAuditRows[0]).toMatchObject({
      action_id: 'change_status',
      result_status: 'failure',
      error_code: 'validation_error',
      target_id: ticketId,
    });

    // Satisfy the close rule by adding a resolution comment, then retry closing.
    const threadId = uuidv4();
    const commentId = uuidv4();
    const nowIso = new Date().toISOString();
    await t('comment_threads').insert({
      tenant: testTenant,
      thread_id: threadId,
      ticket_id: ticketId,
      project_task_id: null,
      root_comment_id: commentId,
      is_internal: false,
      reply_count: 0,
      last_activity_at: nowIso,
      created_at: nowIso,
      created_by: authorizedUser.user_id,
    });
    await t('comments').insert({
      tenant: testTenant,
      comment_id: commentId,
      thread_id: threadId,
      ticket_id: ticketId,
      note: 'Reset VPN profile and verified tunnel reconnect.',
      is_internal: false,
      is_resolution: true,
      user_id: authorizedUser.user_id,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const succeeded = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: testTenant,
      user: authorizedUser,
      target: { entityType: 'ticket', ticketId },
      input: { statusId: boardAClosedStatusId },
    });

    expect(succeeded.success).toBe(true);
    const closedRow = await t('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'closed_at', 'closed_by', 'response_state');
    expect(closedRow.status_id).toBe(boardAClosedStatusId);
    expect(closedRow.is_closed).toBe(true);
    expect(closedRow.closed_at).toBeTruthy();
    expect(closedRow.closed_by).toBe(authorizedUser.user_id);
    expect(closedRow.response_state).toBeNull();

    expect(publishWorkflowEventMock).toHaveBeenCalledTimes(1);
    expect(publishWorkflowEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'TICKET_STATUS_CHANGED',
        payload: expect.objectContaining({
          ticketId,
          previousStatusId: boardAOpenStatusId,
          newStatusId: boardAClosedStatusId,
        }),
      })
    );

    const allAuditRows = await t('teams_audit_events')
      .where({ action_id: 'change_status' })
      .orderBy('created_at', 'asc');
    expect(allAuditRows).toHaveLength(2);
    expect(allAuditRows.map((row: any) => row.result_status)).toEqual(['failure', 'success']);
  });
});
