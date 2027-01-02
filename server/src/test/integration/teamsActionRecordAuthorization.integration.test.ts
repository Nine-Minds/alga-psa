/**
 * Record-level ticket authorization across the Teams action registry, against real PostgreSQL and the
 * real authorization kernel. Plan: docs/plans/2026-12-26-teams-action-registry-authz-plan.md
 * (cases 1-12), plus case 13 for Teams ticket search.
 *
 * Every user holds the coarse permissions, so a denial can come only from the bundle record rules.
 * Nothing about authorization is mocked.
 */

import { rm } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import type { IUserWithRoles } from '@alga-psa/types';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  executeTeamsAction,
  resetTeamsActionIdempotencyCache,
  type TeamsActionRequest,
  type TeamsActionResult,
} from '@alga-psa/ee-microsoft-teams/lib/teams/actions/teamsActionRegistry';
import { searchTeamsTickets } from '@alga-psa/ee-microsoft-teams/lib/teams/teamsPsaData';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const { publishWorkflowEventMock } = vi.hoisted(() => ({
  publishWorkflowEventMock: vi.fn(),
}));

let testDb: Knex;
let testTenant: string;

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis unavailable in Teams record authorization integration tests');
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

const TEST_DB = 'test_database_teams_record_authz';

function t(table: string) {
  return tenantDb(testDb, testTenant).table(table);
}

type RuleSpec = {
  action: 'read' | 'update' | 'create';
  templateKey: 'selected_boards' | 'selected_clients' | 'assigned';
  config: Record<string, unknown>;
};

describe('Teams action registry record-level ticket authorization (DB integration)', () => {
  let migrationsDir: string;
  let previousEdition: string | undefined;
  let previousPublicEdition: string | undefined;

  let clientA: string;
  let clientB: string;
  let boardA: string;
  let boardB: string;
  let statusA: string;
  let statusB: string;
  let priorityId: string;

  let unrestricted: IUserWithRoles;
  let boardLimited: IUserWithRoles;
  let clientLimited: IUserWithRoles;
  let createBoardLimited: IUserWithRoles;
  let readBoardLimited: IUserWithRoles;
  let assignedOnly: IUserWithRoles;
  let assignee: IUserWithRoles;

  async function seedRole(): Promise<string> {
    const roleId = uuidv4();
    await t('roles').insert({
      tenant: testTenant,
      role_id: roleId,
      role_name: `Teams Record Authz ${roleId.slice(0, 8)}`,
      description: 'Every coarse permission the Teams ticket actions ask for',
      msp: true,
      client: false,
    });

    const pairs: Array<[string, string]> = [
      ['ticket', 'read'],
      ['ticket', 'update'],
      ['ticket', 'create'],
      ['time_entry', 'create'],
      ['time_entry', 'read'],
      ['project', 'read'],
    ];
    for (const [resource, action] of pairs) {
      const existing = await t('permissions').where({ resource, action }).first('permission_id');
      const permissionId = existing?.permission_id ?? uuidv4();
      if (!existing) {
        await t('permissions').insert({
          tenant: testTenant,
          permission_id: permissionId,
          resource,
          action,
          msp: true,
          client: false,
        });
      }
      await t('role_permissions').insert({ tenant: testTenant, role_id: roleId, permission_id: permissionId });
    }
    return roleId;
  }

  async function seedUser(roleId: string, firstName: string): Promise<IUserWithRoles> {
    const email = `${firstName.toLowerCase()}-${uuidv4().slice(0, 8)}@msp.example`;
    const userId = await createUser(testDb, testTenant, {
      email,
      first_name: firstName,
      last_name: 'Tech',
      user_type: 'internal',
    });
    await t('user_roles').insert({ tenant: testTenant, user_id: userId, role_id: roleId });
    return {
      user_id: userId,
      tenant: testTenant,
      user_type: 'internal',
      first_name: firstName,
      last_name: 'Tech',
      email,
      roles: [],
    } as unknown as IUserWithRoles;
  }

  async function narrow(user: IUserWithRoles, rules: RuleSpec[]): Promise<void> {
    const actorUserId = unrestricted.user_id;
    const bundle = await createAuthorizationBundle(testDb, {
      tenant: testTenant,
      name: `Teams authz ${uuidv4().slice(0, 8)}`,
      actorUserId,
    });
    for (const rule of rules) {
      await upsertBundleRule(testDb, {
        tenant: testTenant,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType: 'ticket',
        action: rule.action,
        templateKey: rule.templateKey,
        config: rule.config,
        actorUserId,
      });
    }
    await publishBundleRevision(testDb as any, {
      tenant: testTenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId,
    });
    await createBundleAssignment(testDb, {
      tenant: testTenant,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: user.user_id,
      actorUserId,
    });
  }

  async function seedTicket(overrides: Record<string, unknown> = {}): Promise<{ id: string; number: string; title: string }> {
    const id = uuidv4();
    const number = `AZ-${id.slice(0, 8).toUpperCase()}`;
    const title = `Record authz ticket ${id.slice(0, 8)}`;
    const boardId = (overrides.board_id as string | undefined) ?? boardA;
    await t('tickets').insert({
      tenant: testTenant,
      ticket_id: id,
      ticket_number: number,
      title,
      client_id: clientA,
      board_id: boardId,
      status_id: boardId === boardA ? statusA : statusB,
      priority_id: priorityId,
      is_closed: false,
      entered_by: unrestricted.user_id,
      entered_at: new Date(),
      updated_at: new Date(),
      ...overrides,
    });
    return { id, number, title };
  }

  const run = (
    user: IUserWithRoles,
    request: Omit<TeamsActionRequest, 'tenantId' | 'user' | 'surface'> & { surface?: TeamsActionRequest['surface'] }
  ): Promise<TeamsActionResult> =>
    executeTeamsAction({ surface: 'bot', tenantId: testTenant, user, ...request });

  const ticketTarget = (ticketId: string) => ({ entityType: 'ticket' as const, ticketId });

  const assign = (user: IUserWithRoles, reference: string, note: string) =>
    run(user, {
      actionId: 'assign_ticket',
      target: ticketTarget(reference),
      input: { assigneeId: assignee.user_id, note },
    });

  const createTicket = (
    user: IUserWithRoles,
    selection: { clientId: string; boardId: string; title?: string; idempotencyKey?: string }
  ) =>
    run(user, {
      actionId: 'create_ticket_from_message',
      surface: 'message_extension',
      idempotencyKey: selection.idempotencyKey ?? uuidv4(),
      input: {
        title: selection.title ?? `Created ${uuidv4()}`,
        description: 'Raised from a Teams message.',
        boardId: selection.boardId,
        statusId: selection.boardId === boardA ? statusA : statusB,
        clientId: selection.clientId,
      },
    });

  const updateFromMessage = (user: IUserWithRoles, ticketId: string, updateType: string) =>
    run(user, {
      actionId: 'update_from_message',
      surface: 'message_extension',
      input: {
        targetEntityType: 'ticket',
        targetId: ticketId,
        updateType,
        content: `Teams ${updateType}`,
      },
    });

  const logTime = (user: IUserWithRoles, ticketId: string, input: Record<string, unknown> = {}) =>
    run(user, {
      actionId: 'log_time',
      target: ticketTarget(ticketId),
      input: { startTime: '2026-03-07T10:00:00.000Z', durationMinutes: 30, ...input },
    });

  const comments = (ticketId: string) => t('comments').where({ ticket_id: ticketId });
  const threads = (ticketId: string) => t('comment_threads').where({ ticket_id: ticketId });
  const timeEntries = () => t('time_entries').select('work_item_id', 'user_id');
  const assignedTo = async (ticketId: string) =>
    (await t('tickets').where({ ticket_id: ticketId }).first('assigned_to'))?.assigned_to ?? null;
  const ticketsTitled = (title: string) => t('tickets').where({ title }).select('ticket_id');
  const createdEvents = () =>
    publishWorkflowEventMock.mock.calls.filter(([event]) => event?.eventType === 'TICKET_CREATED');

  async function expectForbiddenAudit(user: IUserWithRoles, actionId: string): Promise<void> {
    const rows = await t('teams_audit_events').where({ action_id: actionId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_user_id: user.user_id,
      result_status: 'failure',
      error_code: 'forbidden',
    });
  }

  beforeAll(async () => {
    previousEdition = process.env.EDITION;
    previousPublicEdition = process.env.NEXT_PUBLIC_EDITION;
    process.env.EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';

    wireLocalTestDbEnv();
    migrationsDir = buildMergedEeMigrationsDir();
    testDb = await createTestDbConnection({ databaseName: TEST_DB, migrationsDir, runSeeds: false });

    testTenant = await createTenant(testDb, `TeamsRecordAuthz ${uuidv4().slice(0, 6)}`);
    clientA = await createClient(testDb, testTenant, 'Fabrikam Industries');
    clientB = await createClient(testDb, testTenant, 'Contoso Logistics');

    const roleId = await seedRole();
    unrestricted = await seedUser(roleId, 'Una');
    boardLimited = await seedUser(roleId, 'Bo');
    clientLimited = await seedUser(roleId, 'Cleo');
    createBoardLimited = await seedUser(roleId, 'Cam');
    readBoardLimited = await seedUser(roleId, 'Rae');
    assignedOnly = await seedUser(roleId, 'Ada');
    assignee = await seedUser(roleId, 'Ash');

    boardA = uuidv4();
    boardB = uuidv4();
    await t('boards').insert([
      { tenant: testTenant, board_id: boardA, board_name: 'Service Desk', is_default: true },
      { tenant: testTenant, board_id: boardB, board_name: 'Escalations', is_default: false },
    ]);

    statusA = uuidv4();
    statusB = uuidv4();
    await t('statuses').insert(
      [
        [statusA, boardA],
        [statusB, boardB],
      ].map(([statusId, boardId]) => ({
        tenant: testTenant,
        status_id: statusId,
        board_id: boardId,
        name: 'New',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
      }))
    );

    priorityId = uuidv4();
    await t('priorities').insert({
      tenant: testTenant,
      priority_id: priorityId,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#ef4444',
      created_by: unrestricted.user_id,
    });

    const onlyBoardB = { selectedBoardIds: [boardB] };
    await narrow(boardLimited, [
      { action: 'read', templateKey: 'selected_boards', config: onlyBoardB },
      { action: 'update', templateKey: 'selected_boards', config: onlyBoardB },
    ]);
    await narrow(clientLimited, [
      { action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);
    await narrow(createBoardLimited, [{ action: 'create', templateKey: 'selected_boards', config: onlyBoardB }]);
    await narrow(readBoardLimited, [{ action: 'read', templateKey: 'selected_boards', config: onlyBoardB }]);
    await narrow(assignedOnly, [
      { action: 'read', templateKey: 'assigned', config: {} },
      { action: 'update', templateKey: 'assigned', config: {} },
    ]);

    await t('teams_integrations').insert({
      tenant: testTenant,
      selected_profile_id: null,
      install_status: 'active',
      enabled_capabilities: JSON.stringify(['personal_bot', 'channel_bot', 'message_extension']),
      notification_categories: JSON.stringify(['assignment']),
      allowed_actions: JSON.stringify(['assign_ticket', 'log_time']),
      app_id: 'teams-app-record-authz',
      package_metadata: JSON.stringify({ baseUrl: 'https://psa.example.test' }),
      created_by: unrestricted.user_id,
      updated_by: unrestricted.user_id,
    });
  }, 180_000);

  beforeEach(async () => {
    resetTeamsActionIdempotencyCache();
    publishWorkflowEventMock.mockReset();
    publishWorkflowEventMock.mockResolvedValue(undefined);
    await t('teams_audit_events').delete();
    await t('time_entries').delete();
    // my_tickets lists by assignee, so no test inherits another's assignments.
    await t('tickets').update({ assigned_to: null });
  });

  afterAll(async () => {
    if (previousEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = previousEdition;
    if (previousPublicEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
    else process.env.NEXT_PUBLIC_EDITION = previousPublicEdition;
    await testDb?.destroy().catch(() => undefined);
    if (migrationsDir) await rm(migrationsDir, { recursive: true, force: true }).catch(() => undefined);
  }, 60_000);

  describe('case 1: assign_ticket', () => {
    it.each(['id', 'number'] as const)('refuses a hidden ticket referenced by %s, leaving it untouched', async (by) => {
      const hidden = await seedTicket();

      const result = await assign(boardLimited, hidden[by], 'Should never be written');

      expect(await assignedTo(hidden.id)).toBeNull();
      expect(await comments(hidden.id)).toHaveLength(0);
      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      await expectForbiddenAudit(boardLimited, 'assign_ticket');
    });

    it('control: assigns and notes where the record rules allow it', async () => {
      const visible = await seedTicket({ board_id: boardB });
      const other = await seedTicket();

      expect(await assign(boardLimited, visible.id, 'Board B note')).toMatchObject({ success: true });
      expect(await assign(unrestricted, other.id, 'Board A note')).toMatchObject({ success: true });

      for (const ticket of [visible, other]) {
        expect(await assignedTo(ticket.id)).toBe(assignee.user_id);
        expect(await comments(ticket.id)).toHaveLength(1);
      }
    });
  });

  describe('case 2: create_ticket_from_message for a client outside scope', () => {
    it('refuses, creating no ticket and no creation event', async () => {
      const title = `Out of scope client ${uuidv4()}`;

      const result = await createTicket(clientLimited, { clientId: clientB, boardId: boardA, title });

      expect(await ticketsTitled(title)).toHaveLength(0);
      expect(createdEvents()).toHaveLength(0);
      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      await expectForbiddenAudit(clientLimited, 'create_ticket_from_message');
    });

    it.each([
      ['the limited user for client A', () => clientLimited, () => clientA],
      ['an unrestricted user for client B', () => unrestricted, () => clientB],
    ])('control: creates for %s', async (_label, user, clientId) => {
      const title = `In scope client ${uuidv4()}`;

      const result = await createTicket(user(), { clientId: clientId(), boardId: boardA, title });

      expect(result).toMatchObject({ success: true });
      expect(await ticketsTitled(title)).toHaveLength(1);
      expect(createdEvents()).toHaveLength(1);
    });
  });

  describe('case 3: create_ticket_from_message under a create board rule', () => {
    it('refuses a board outside scope', async () => {
      const title = `Out of scope board ${uuidv4()}`;

      const result = await createTicket(createBoardLimited, { clientId: clientA, boardId: boardA, title });

      expect(await ticketsTitled(title)).toHaveLength(0);
      expect(createdEvents()).toHaveLength(0);
      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      await expectForbiddenAudit(createBoardLimited, 'create_ticket_from_message');
    });

    it('control: creates on the permitted board', async () => {
      const title = `In scope board ${uuidv4()}`;

      const result = await createTicket(createBoardLimited, { clientId: clientA, boardId: boardB, title });

      expect(result).toMatchObject({ success: true });
      expect(await ticketsTitled(title)).toHaveLength(1);
    });
  });

  it('case 4: ticket creation respects the actor’s board fence', async () => {
    const title = `Read board rule ${uuidv4()}`;

    const denied = await createTicket(readBoardLimited, { clientId: clientA, boardId: boardA, title });
    expect(denied).toMatchObject({ success: false, error: { code: 'forbidden' } });
    expect(await ticketsTitled(title)).toEqual([]);

    const allowed = await createTicket(readBoardLimited, { clientId: clientA, boardId: boardB, title });
    expect(allowed).toMatchObject({ success: true });
    expect(await ticketsTitled(title)).toHaveLength(1);
  });

  describe.each(['internal_note', 'customer_reply'])('case 5: update_from_message %s', (updateType) => {
    it('refuses a hidden ticket, writing no comment or thread', async () => {
      const hidden = await seedTicket();

      const result = await updateFromMessage(boardLimited, hidden.id, updateType);

      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      expect(await comments(hidden.id)).toHaveLength(0);
      expect(await threads(hidden.id)).toHaveLength(0);
      await expectForbiddenAudit(boardLimited, 'update_from_message');
    });

    it('control: writes on a visible ticket', async () => {
      const visible = await seedTicket({ board_id: boardB });

      const result = await updateFromMessage(boardLimited, visible.id, updateType);

      expect(result).toMatchObject({ success: true });
      expect(await comments(visible.id)).toHaveLength(1);
    });
  });

  describe('case 6: update_from_message continue_in_tab', () => {
    it('refuses a hidden ticket and returns no link to it', async () => {
      const hidden = await seedTicket();

      const result = await updateFromMessage(boardLimited, hidden.id, 'continue_in_tab');

      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      expect(JSON.stringify(result)).not.toContain(hidden.id);
      await expectForbiddenAudit(boardLimited, 'update_from_message');
    });

    it('control: links to a visible ticket', async () => {
      const visible = await seedTicket({ board_id: boardB });

      const result = await updateFromMessage(boardLimited, visible.id, 'continue_in_tab');

      expect(result).toMatchObject({ success: true });
      expect(JSON.stringify(result)).toContain(visible.id);
    });
  });

  describe('case 7: open_record', () => {
    it.each(['id', 'number'] as const)('refuses a hidden ticket referenced by %s without revealing it', async (by) => {
      const hidden = await seedTicket();

      const result = await run(boardLimited, { actionId: 'open_record', target: ticketTarget(hidden[by]) });

      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      expect(JSON.stringify(result)).not.toContain(hidden.title);
    });

    it('control: opens a visible ticket', async () => {
      const visible = await seedTicket({ board_id: boardB });

      const result = await run(boardLimited, { actionId: 'open_record', target: ticketTarget(visible.id) });

      expect(result).toMatchObject({ success: true });
      expect(JSON.stringify(result)).toContain(visible.title);
    });
  });

  describe('case 8: log_time on a ticket', () => {
    it('refuses a hidden ticket, writing no time entry', async () => {
      const hidden = await seedTicket();

      const result = await logTime(boardLimited, hidden.id);

      expect(result).toMatchObject({ success: false, error: { code: 'forbidden' } });
      expect(await timeEntries()).toHaveLength(0);
      await expectForbiddenAudit(boardLimited, 'log_time');
    });

    it('control: logs time on a visible ticket', async () => {
      const visible = await seedTicket({ board_id: boardB });

      const result = await logTime(boardLimited, visible.id);

      expect(result).toMatchObject({ success: true });
      expect(await timeEntries()).toEqual([{ work_item_id: visible.id, user_id: boardLimited.user_id }]);
    });
  });

  describe('case 9: log_time target and workItemId', () => {
    it.each(['id', 'number'] as const)('rejects a hidden ticket %s in workItemId behind a visible target', async (by) => {
      const visible = await seedTicket({ board_id: boardB });
      const hidden = await seedTicket();

      const result = await logTime(boardLimited, visible.id, { entityType: 'ticket', workItemId: hidden[by] });

      expect(result).toMatchObject({ success: false, error: { code: 'validation_error' } });
      expect(await timeEntries()).toHaveLength(0);
    });

    it('rejects an entityType that differs from the target type', async () => {
      const visible = await seedTicket({ board_id: boardB });

      const result = await logTime(unrestricted, visible.id, { entityType: 'project_task', workItemId: visible.id });

      expect(result).toMatchObject({ success: false, error: { code: 'validation_error' } });
      expect(await timeEntries()).toHaveLength(0);
    });

    it.each(['id', 'number'] as const)('control: accepts a matching ticket %s and writes the ticket id', async (by) => {
      const visible = await seedTicket({ board_id: boardB });

      const result = await logTime(boardLimited, visible.id, { entityType: 'ticket', workItemId: visible[by] });

      expect(result.error).toBeUndefined();
      expect(await timeEntries()).toEqual([{ work_item_id: visible.id, user_id: boardLimited.user_id }]);
    });
  });

  describe('case 10: my_tickets', () => {
    const seedAssigned = async (userId: string) => ({
      visible: await seedTicket({ board_id: boardB, assigned_to: userId, entered_at: new Date('2026-01-01') }),
      hidden: await seedTicket({ assigned_to: userId, entered_at: new Date('2026-02-01') }),
    });
    const myTickets = async (user: IUserWithRoles, limit: number) => {
      const result = await run(user, { actionId: 'my_tickets', input: { limit } });
      expect(result).toMatchObject({ success: true });
      return result.success ? result.items.map((item) => item.id) : [];
    };

    it('lists only readable tickets, narrowing before the limit', async () => {
      const { visible } = await seedAssigned(boardLimited.user_id);

      expect(await myTickets(boardLimited, 1)).toEqual([visible.id]);
    });

    it('control: an unrestricted user sees both', async () => {
      const { visible, hidden } = await seedAssigned(unrestricted.user_id);

      expect(await myTickets(unrestricted, 2)).toEqual([hidden.id, visible.id]);
    });
  });

  it('case 11: an "assigned to me" user can reassign with a note in one action', async () => {
    const own = await seedTicket({ assigned_to: assignedOnly.user_id });

    const result = await assign(assignedOnly, own.id, 'Handing over');

    expect(result).toMatchObject({ success: true });
    expect(await assignedTo(own.id)).toBe(assignee.user_id);
    expect(await comments(own.id)).toHaveLength(1);
  });

  describe('case 12: create replay lookup', () => {
    const seedCreated = async () => {
      const idempotencyKey = uuidv4();
      const title = `Replay original ${uuidv4()}`;
      const selection = { clientId: clientA, boardId: boardA, title, idempotencyKey };
      const original = await createTicket(unrestricted, selection);
      expect(original).toMatchObject({ success: true });
      resetTeamsActionIdempotencyCache();
      // A create result names no target; the row and the returned link identify the ticket.
      const [{ ticket_id: originalId }] = await ticketsTitled(title);
      expect(JSON.stringify(original)).toContain(originalId);
      return { selection, originalId: originalId as string };
    };

    it("does not return another user's ticket for their key", async () => {
      const { selection, originalId } = await seedCreated();
      const ownTitle = `Replay other ${uuidv4()}`;

      const result = await createTicket(boardLimited, { ...selection, boardId: boardB, title: ownTitle });

      expect(JSON.stringify(result)).not.toContain(originalId);
      expect(JSON.stringify(result)).not.toContain(selection.title);
      expect(await ticketsTitled(ownTitle)).toHaveLength(1);
    });

    it('control: the creator retry returns the original without a duplicate', async () => {
      const { selection, originalId } = await seedCreated();

      const retry = await createTicket(unrestricted, selection);

      expect(retry).toMatchObject({ success: true });
      expect(JSON.stringify(retry)).toContain(originalId);
      expect(await ticketsTitled(selection.title)).toHaveLength(1);
    });
  });

  describe('case 13: searchTeamsTickets', () => {
    const seedMatches = async () => {
      const token = `needle-${uuidv4().slice(0, 8)}`;
      return {
        token,
        visible: await seedTicket({ board_id: boardB, title: `${token} visible`, entered_at: new Date('2026-01-01') }),
        hidden: await seedTicket({ title: `${token} hidden`, entered_at: new Date('2026-02-01') }),
      };
    };
    const search = async (user: IUserWithRoles, query: string, limit: number) =>
      (await runWithTenant(testTenant, () => searchTeamsTickets({ tenantId: testTenant, user, query, limit })))
        .map((ticket) => ticket.ticket_id);

    it('omits a hidden ticket that matches the query', async () => {
      const { token, visible } = await seedMatches();

      expect(await search(boardLimited, token, 5)).toEqual([visible.id]);
    });

    it('does not let a newer hidden match crowd out an older visible one at the limit', async () => {
      const { token, visible } = await seedMatches();

      expect(await search(boardLimited, token, 1)).toEqual([visible.id]);
    });

    it('control: an unrestricted user sees both', async () => {
      const { token, visible, hidden } = await seedMatches();

      expect(await search(unrestricted, token, 5)).toEqual([hidden.id, visible.id]);
    });
  });
});
