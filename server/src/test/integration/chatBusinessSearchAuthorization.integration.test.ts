/**
 * The in-app AI chat tool `search_business_data` against the real ticket read policy: real
 * PostgreSQL, real authorization bundles, real indexers and the real `app_search_index`. Only the
 * LLM client and the session lookup are mocked.
 *
 * Every ticket shares one client, board and search term, so only the relationship rule can separate
 * the readable tickets from the denied ones.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { runAppSearch } from '@alga-psa/search/runAppSearch';
import { getIndexer } from '@alga-psa/search';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { ChatCompletionsService } from '@ee/services/chatCompletionsService';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { describeWithDb } from '../../../test-utils/requireDb';
import {
  createCloseRulesFixture,
  insertResolutionComment,
  insertTicket,
  type CloseRulesFixture,
} from './helpers/closeRulesFixture';

const getCurrentUserMock = vi.hoisted(() => vi.fn());

vi.mock('openai', () => ({ default: class OpenAI {} }));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrentUser: getCurrentUserMock,
}));

const describeDb = await describeWithDb();

type TicketKey =
  | 'enteredByMe'
  | 'assignedToMe'
  | 'assignedToReport'
  | 'unrelated'
  | 'unassigned'
  | 'myTeam'
  | 'otherTeam';

const TICKET_KEYS: TicketKey[] = [
  'enteredByMe', 'assignedToMe', 'assignedToReport', 'unrelated', 'unassigned', 'myTeam', 'otherTeam',
];

const RULES: Array<[string, TicketKey[]]> = [
  ['own', ['enteredByMe']],
  ['assigned', ['assignedToMe']],
  ['managed', ['assignedToReport']],
  ['own_or_assigned', ['enteredByMe', 'assignedToMe']],
  ['own_or_managed', ['enteredByMe', 'assignedToReport']],
  ['same_team', ['myTeam']],
];

interface SeededTicket {
  ticketId: string;
  commentIds: string[];
  /** Unique word carried by the ticket title and by both comment bodies. */
  marker: string;
}

describeDb('AI chat business search authorization on PostgreSQL', () => {
  let db: Knex;
  let tenant: string;
  let user: any;
  let fixture: CloseRulesFixture;
  let tickets: Record<TicketKey, SeededTicket>;
  let otherClientTicket: SeededTicket;
  let otherBoardTicket: SeededTicket;
  let foreignTicket: SeededTicket;
  let otherClientId: string;

  async function index(objectType: 'ticket' | 'ticket_comment', tenantId: string, id: string) {
    const doc = await getIndexer(objectType)!.loadOne(db, tenantId, id);
    if (!doc) throw new Error(`Nothing to index for ${objectType} ${id}`);
    await upsertSearchDoc(db, doc);
  }

  async function seedTicket(
    target: CloseRulesFixture,
    marker: string,
    updatedAt: string,
    overrides: Record<string, unknown>,
    withComments = true,
  ): Promise<SeededTicket> {
    const ticketId = await insertTicket(db, target, {
      title: `Needle ${marker}`,
      updated_at: updatedAt,
      ...overrides,
    });
    await index('ticket', target.tenantId, ticketId);
    const commentIds: string[] = [];
    for (const isInternal of withComments ? [false, true] : []) {
      const commentId = await insertResolutionComment(db, target, ticketId, {
        note: `needle ${marker} ${isInternal ? 'internal' : 'public'} remark`,
        is_internal: isInternal,
        publish_state: 'published',
        created_at: updatedAt,
        updated_at: updatedAt,
      });
      await index('ticket_comment', target.tenantId, commentId);
      commentIds.push(commentId);
    }
    return { ticketId, commentIds, marker };
  }

  async function createTeam(managerId: string, memberId: string): Promise<string> {
    const teamId = randomUUID();
    await tenantDb(db, tenant).table('teams').insert({ tenant, team_id: teamId, team_name: `Team ${teamId}`, manager_id: managerId });
    await tenantDb(db, tenant).table('team_members').insert({ tenant, team_id: teamId, user_id: memberId });
    return teamId;
  }

  async function assignRule(templateKey: string, config?: Record<string, unknown>): Promise<string> {
    const bundle = await createAuthorizationBundle(db, { tenant, name: `Chat search ${randomUUID()}`, actorUserId: user.user_id });
    await upsertBundleRule(db, {
      tenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: templateKey as any,
      config,
      actorUserId: user.user_id,
    });
    const rule = await tenantDb(db, tenant).table('authorization_bundle_rules')
      .where({ revision_id: bundle.revisionId, template_key: templateKey })
      .first('rule_id');
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: user.user_id });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: user.user_id, actorUserId: user.user_id });
    return rule.rule_id;
  }

  const chatSearch = (args: Record<string, unknown> = {}): Promise<any> =>
    (ChatCompletionsService as any).searchBusinessData(
      { query: 'needle', limit: 25, ...args },
      { tenantId: tenant, userId: user.user_id },
    );

  const idsOf = (seeded: SeededTicket[]) => seeded.flatMap((ticket) => [ticket.ticketId, ...ticket.commentIds]).sort();

  /** Exact IDs and counts, and no trace of a denied ticket anywhere in what the model receives. */
  function expectOnly(result: any, readable: SeededTicket[]) {
    expect(result.error).toBeUndefined();
    expect(result.results.map((row: any) => row.id).sort()).toEqual(idsOf(readable));
    expect(result.totalCount).toBe(idsOf(readable).length);
    const commentCount = readable.reduce((sum, ticket) => sum + ticket.commentIds.length, 0);
    expect(result.countsByType).toEqual({
      ...(readable.length ? { ticket: readable.length } : {}),
      ...(commentCount ? { ticket_comment: commentCount } : {}),
    });
    const serialized = JSON.stringify(result);
    const all = [...Object.values(tickets), otherClientTicket, otherBoardTicket, foreignTicket];
    for (const denied of all.filter((ticket) => !readable.includes(ticket))) {
      expect(serialized).not.toContain(denied.marker);
      for (const id of [denied.ticketId, ...denied.commentIds]) expect(serialized).not.toContain(id);
    }
  }

  const everyLocalTicket = () => [...Object.values(tickets), otherClientTicket, otherBoardTicket];

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection();
    tenant = await createTenant(db, `Chat search ${randomUUID()}`);
    const userId = await createUser(db, tenant);
    const reportId = await createUser(db, tenant);
    const strangerId = await createUser(db, tenant);
    await tenantDb(db, tenant).table('users').where({ user_id: reportId }).update({ reports_to: userId });
    user = { user_id: userId, tenant, user_type: 'internal', roles: [] };
    getCurrentUserMock.mockResolvedValue(user);

    const roleId = randomUUID();
    const permissionId = randomUUID();
    await tenantDb(db, tenant).table('roles').insert({ tenant, role_id: roleId, role_name: `Chat reader ${roleId}`, msp: true, client: false });
    await tenantDb(db, tenant).table('permissions').insert({ tenant, permission_id: permissionId, resource: 'ticket', action: 'read', msp: true, client: false });
    await tenantDb(db, tenant).table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    await tenantDb(db, tenant).table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });

    fixture = await createCloseRulesFixture(db, tenant, userId);
    const myTeamId = await createTeam(userId, userId);
    const otherTeamId = await createTeam(strangerId, strangerId);

    // Readable-by-default values: entered by a stranger, assigned to a stranger, no team.
    const base = { entered_by: strangerId, assigned_to: strangerId };
    const overrides: Record<TicketKey, Record<string, unknown>> = {
      enteredByMe: { entered_by: userId },
      assignedToMe: { assigned_to: userId },
      assignedToReport: { assigned_to: reportId },
      unrelated: {},
      unassigned: { assigned_to: null },
      myTeam: { assigned_team_id: myTeamId },
      otherTeam: { assigned_team_id: otherTeamId },
    };
    tickets = {} as Record<TicketKey, SeededTicket>;
    for (const key of TICKET_KEYS) {
      tickets[key] = await seedTicket(fixture, `marker${key.toLowerCase()}`, '2026-01-01T00:00:00.000Z', { ...base, ...overrides[key] });
    }

    otherClientId = await createClient(db, tenant, `Chat other client ${randomUUID()}`);
    otherClientTicket = await seedTicket(fixture, 'markerotherclient', '2026-01-01T00:00:00.000Z',
      { ...base, client_id: otherClientId, contact_name_id: null }, false);
    const otherBoard = await createCloseRulesFixture(db, tenant, userId);
    otherBoardTicket = await seedTicket(fixture, 'markerotherboard', '2026-01-01T00:00:00.000Z',
      { ...base, board_id: otherBoard.boardId, status_id: otherBoard.openStatusId }, false);

    const foreignTenant = await createTenant(db, `Chat foreign ${randomUUID()}`);
    const foreignUser = await createUser(db, foreignTenant);
    const foreignFixture = await createCloseRulesFixture(db, foreignTenant, foreignUser);
    foreignTicket = await seedTicket(foreignFixture, 'markerforeign', '2026-01-01T00:00:00.000Z', {});
  }, 900_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    getCurrentUserMock.mockResolvedValue(user);
    await tenantDb(db, tenant).table('authorization_bundle_assignments').where({ target_id: user.user_id }).delete();
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('positive control: a user with no bundle reads every ticket and comment of the tenant', async () => {
    expectOnly(await chatSearch(), everyLocalTicket());
  }, 60_000);

  it.each(RULES)('%s returns only the tickets and comments the rule admits', async (templateKey, readable) => {
    await assignRule(templateKey);
    const readableTickets = readable.map((key) => tickets[key]);
    // Relationship rules say nothing about client or board: the other-client and other-board tickets were entered by
    // and assigned to a stranger, so every rule in the table denies them.
    expectOnly(await chatSearch(), readableTickets);
  }, 60_000);

  it('pages through readable rows only when denied tickets rank above them', async () => {
    const readable = [tickets.enteredByMe, tickets.assignedToMe];
    const newer = TICKET_KEYS.filter((key) => !['enteredByMe', 'assignedToMe'].includes(key)).map((key) => tickets[key].ticketId);
    await tenantDb(db, tenant).table('app_search_index')
      .whereIn('object_id', newer)
      .update({ source_updated_at: '2026-06-01T00:00:00.000Z' });
    await assignRule('own_or_assigned');

    for (const sort of ['relevance', 'recent']) {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await chatSearch({ limit: 1, sort, cursor });
        expect(page.results).toHaveLength(1);
        expect(page.totalCount).toBe(6);
        expect(page.countsByType).toEqual({ ticket: 2, ticket_comment: 4 });
        seen.push(page.results[0].id);
        cursor = page.nextCursor;
      } while (cursor && seen.length <= 6);
      expect(seen.sort()).toEqual(idsOf(readable));
    }
  }, 60_000);

  it('returns the same rows and counts when the policy cannot compile to SQL', async () => {
    const ruleId = await assignRule('own_or_assigned');
    await tenantDb(db, tenant).table('authorization_bundle_rules')
      .where({ rule_id: ruleId })
      .update({ constraint_key: 'future_ticket_visibility' });
    expectOnly(await chatSearch(), [tickets.enteredByMe, tickets.assignedToMe]);
  }, 60_000);

  it('returns no ticket data when policy resolution fails', async () => {
    await assignRule('own');
    const bundleService = await import('@alga-psa/authorization/bundles/service');
    const resolver = vi.spyOn(bundleService, 'resolveBundleNarrowingRulesForEvaluation')
      .mockRejectedValue(new Error('resolver unavailable'));
    const result = await chatSearch();
    expect(resolver).toHaveBeenCalled();
    expect(result).toEqual({ error: 'resolver unavailable' });
  }, 60_000);

  it('still applies selected_clients', async () => {
    await assignRule('selected_clients', { selectedClientIds: [fixture.clientId] });
    expectOnly(await chatSearch(), [...Object.values(tickets), otherBoardTicket]);
  }, 60_000);

  it('still applies selected_boards', async () => {
    await assignRule('selected_boards', { selectedBoardIds: [fixture.boardId] });
    expectOnly(await chatSearch(), [...Object.values(tickets), otherClientTicket]);
  }, 60_000);

  it('returns the same rows and totals as app search for the same user and input', async () => {
    await assignRule('own_or_managed');
    const chat = await chatSearch();
    const app = await runWithTenant(tenant, () => runAppSearch(db, tenant, user, { query: 'needle', limit: 25 }));
    expect(chat.results.map((row: any) => row.id)).toEqual(app.results.map((row) => row.id));
    expect(chat.totalCount).toBe(app.totalCount);
    expectOnly(chat, [tickets.enteredByMe, tickets.assignedToReport]);
  }, 60_000);
});
