import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { authorizeTicketRecordAccess } from '@alga-psa/tickets/lib/ticketRecordAuthorization';
import { resolveSearchAclPrincipal } from '@alga-psa/search/acl';
import { runAppSearch, runAppTypeahead } from '@alga-psa/search/runAppSearch';
import { setContactGroups } from '../../../test-utils/contactGroups';
import { TestContext } from '../../../test-utils/testContext';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { createCloseRulesFixture, insertTicket, insertResolutionComment } from './helpers/closeRulesFixture';

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 900_000;
const SEARCH_TABLE = `search_authz_prod_${randomUUID().replaceAll('-', '')}`;
const SEARCH_INDEX = { sql: `(SELECT * FROM ${SEARCH_TABLE}) s`, bindings: [] };
/** A word only the private comment's index row holds. */
const PRIVATE_WORD = 'walrusnote';

describe('production ticket search authorization on PostgreSQL', () => {
  let ctx: TestContext;
  let fixture: Awaited<ReturnType<typeof createCloseRulesFixture>>;
  let db: Knex;
  let allowedClient: string;
  let deniedClient: string;
  let allowedTicket: string;
  let deniedTicket: string;
  let publicComment: string;
  let privateComment: string;
  let scheduledComment: string;
  let deletedComment: string;
  let bundleRuleId: string;
  let portalUser: any;
  let foreignTenantComment: string;
  let deniedParentComment: string;
  let deletedParentComment: string;

  beforeAll(async () => {
    ctx = await helpers.beforeAll({ cleanupTables: ['authorization_bundle_assignments', 'authorization_bundle_rules', 'authorization_bundle_revisions', 'authorization_bundles'] });
    db = ctx.db;
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ctx = await helpers.beforeEach();
    db = ctx.db;
    await db.raw(`CREATE TABLE ${SEARCH_TABLE} (
      tenant uuid NOT NULL, object_type text NOT NULL, object_id text NOT NULL,
      parent_type text, parent_id text, title text NOT NULL, subtitle text, url text NOT NULL,
      source_updated_at timestamptz NOT NULL, metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      body text, visible_to_user_ids uuid[] NOT NULL DEFAULT '{}', visible_to_roles text[] NOT NULL DEFAULT '{}',
      is_internal_only boolean NOT NULL DEFAULT false, is_private boolean NOT NULL DEFAULT false,
      client_scope_id uuid, required_permission text, search_vector tsvector NOT NULL,
      PRIMARY KEY (tenant, object_type, object_id))`);
    fixture = await createCloseRulesFixture(db, ctx.tenantId, ctx.user.user_id);
    const roleId = randomUUID();
    const permissionId = randomUUID();
    await tenantDb(db, ctx.tenantId).table('roles').insert({ tenant: ctx.tenantId, role_id: roleId, role_name: `Search reader ${roleId}`, msp: true, client: false });
    await tenantDb(db, ctx.tenantId).table('permissions').insert({ tenant: ctx.tenantId, permission_id: permissionId, resource: 'ticket', action: 'read', msp: true, client: false });
    await tenantDb(db, ctx.tenantId).table('role_permissions').insert({ tenant: ctx.tenantId, role_id: roleId, permission_id: permissionId });
    await tenantDb(db, ctx.tenantId).table('user_roles').insert({ tenant: ctx.tenantId, user_id: ctx.user.user_id, role_id: roleId });
    const portalUserId = await createUser(db, ctx.tenantId, { user_type: 'client', contact_id: fixture.contactId });
    const portalRoleId = randomUUID();
    const portalPermissionId = randomUUID();
    await tenantDb(db, ctx.tenantId).table('roles').insert({ tenant: ctx.tenantId, role_id: portalRoleId, role_name: `Portal search reader ${portalRoleId}`, msp: false, client: true });
    await tenantDb(db, ctx.tenantId).table('permissions').insert({ tenant: ctx.tenantId, permission_id: portalPermissionId, resource: 'ticket', action: 'read', msp: false, client: true });
    await tenantDb(db, ctx.tenantId).table('role_permissions').insert({ tenant: ctx.tenantId, role_id: portalRoleId, permission_id: portalPermissionId });
    await tenantDb(db, ctx.tenantId).table('user_roles').insert({ tenant: ctx.tenantId, user_id: portalUserId, role_id: portalRoleId });
    allowedClient = fixture.clientId;
    portalUser = { ...ctx.user, user_id: portalUserId, user_type: 'client', contact_id: fixture.contactId, clientId: allowedClient, roles: [] };
    deniedClient = await createClient(db, ctx.tenantId, `Search denied ${randomUUID()}`);
    allowedTicket = await insertTicket(db, fixture, { client_id: allowedClient, contact_name_id: null });
    deniedTicket = await insertTicket(db, fixture, { client_id: deniedClient, contact_name_id: null });
    publicComment = await insertResolutionComment(db, fixture, allowedTicket, { is_internal: false, publish_state: 'published' });
    privateComment = await insertResolutionComment(db, fixture, allowedTicket, { is_internal: true, publish_state: 'published' });
    scheduledComment = await insertResolutionComment(db, fixture, allowedTicket, { is_internal: false, publish_state: 'scheduled' });
    deletedComment = await insertResolutionComment(db, fixture, allowedTicket, { is_internal: false, publish_state: 'published', deleted_at: new Date() });
    const foreignTenant = await createTenant(db, `Search isolated tenant ${randomUUID()}`);
    const foreignUser = await createUser(db, foreignTenant);
    const foreignFixture = await createCloseRulesFixture(db, foreignTenant, foreignUser);
    const foreignTicket = await insertTicket(db, foreignFixture);
    foreignTenantComment = await insertResolutionComment(db, foreignFixture, foreignTicket, { is_internal: false, publish_state: 'published' });
    for (const [commentId, audience] of [[publicComment, 'requester'], [privateComment, 'organization_private']] as const) {
      const comment = await tenantDb(db, ctx.tenantId).table('comments').where({ comment_id: commentId }).first('thread_id');
      await tenantDb(db, ctx.tenantId).table('comment_threads').where({ thread_id: comment.thread_id }).update({
        collaboration_audience: audience,
        is_internal: audience !== 'requester',
      });
    }
    deniedParentComment = await insertResolutionComment(db, fixture, deniedTicket, { is_internal: false, publish_state: 'published' });
    const deletedParentTicket = await insertTicket(db, fixture, { client_id: allowedClient, contact_name_id: null });
    deletedParentComment = await insertResolutionComment(db, fixture, deletedParentTicket, { is_internal: false, publish_state: 'published' });
    const deletedParentThread = await tenantDb(db, ctx.tenantId).table('comments').where({ comment_id: deletedParentComment }).first('thread_id');
    await tenantDb(db, ctx.tenantId).table('comments').where({ comment_id: deletedParentComment }).delete();
    await tenantDb(db, ctx.tenantId).table('comment_threads').where({ thread_id: deletedParentThread.thread_id }).delete();
    await tenantDb(db, ctx.tenantId).table('tickets').where({ ticket_id: deletedParentTicket }).delete();

    const bundle = await createAuthorizationBundle(db, {
      tenant: ctx.tenantId,
      name: `Search selected clients ${randomUUID()}`,
      actorUserId: ctx.user.user_id,
    });
    await upsertBundleRule(db, {
      tenant: ctx.tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'ticket',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [allowedClient] },
      actorUserId: ctx.user.user_id,
    });
    const rule = await tenantDb(db, ctx.tenantId).table('authorization_bundle_rules')
      .where({ revision_id: bundle.revisionId, template_key: 'selected_clients' })
      .first('rule_id');
    bundleRuleId = rule.rule_id;
    await publishBundleRevision(db as any, {
      tenant: ctx.tenantId,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: ctx.user.user_id,
    });
    await createBundleAssignment(db, {
      tenant: ctx.tenantId,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: ctx.user.user_id,
      actorUserId: ctx.user.user_id,
    });

    const commentIds = [publicComment, privateComment, scheduledComment, deletedComment, deniedParentComment, deletedParentComment, randomUUID(), foreignTenantComment];
    const rows = [
      ...[allowedTicket, deniedTicket].map((ticketId) => ({ object_type: 'ticket', object_id: ticketId, required_permission: 'ticket:read' })),
      ...commentIds.map((commentId) => ({ object_type: 'ticket_comment', object_id: commentId, required_permission: 'ticket:read' })),
    ];
    await db(SEARCH_TABLE).insert(rows.map((row) => ({
      tenant: ctx.tenantId,
      ...row,
      client_scope_id: row.object_id === deniedTicket || row.object_id === deniedParentComment ? deniedClient : allowedClient,
      title: 'Needle source record',
      url: `/search/${row.object_type}/${row.object_id}`,
      source_updated_at: '2026-01-01T00:00:00.000Z',
      metadata: JSON.stringify({}),
      body: row.object_id === privateComment ? `needle source ${PRIVATE_WORD}` : 'needle source',
      search_vector: db.raw("to_tsvector('english', ?)", [row.object_id === privateComment ? `needle source ${PRIVATE_WORD}` : 'needle source']),
    })));
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await helpers.afterEach();
  });

  afterAll(async () => {
    await helpers.afterAll();
  }, HOOK_TIMEOUT);

  it('uses the actual principal resolver, SQL compiler and record evaluator with production UUID columns', async () => {
    await runWithTenant(ctx.tenantId, async () => {
    const principal = await resolveSearchAclPrincipal(db, ctx.user, { mode: 'all' });
    expect(principal.permissions).toContain('ticket:read');

    await expect(authorizeTicketRecordAccess({ trx: db, tenant: ctx.tenantId, user: ctx.user, ticketId: allowedTicket, action: 'read' })).resolves.toBeTruthy();
    await expect(authorizeTicketRecordAccess({ trx: db, tenant: ctx.tenantId, user: ctx.user, ticketId: deniedTicket, action: 'read' })).rejects.toThrow('Permission denied');

    const compiled = await runAppSearch(db, ctx.tenantId, ctx.user, { query: 'needle', types: ['ticket', 'ticket_comment'] as any, limit: 10 }, SEARCH_INDEX);
    expect(compiled.results.map(({ id }) => id)).toEqual(expect.arrayContaining([allowedTicket, publicComment, privateComment]));
    expect(compiled.results.map(({ id }) => id)).not.toEqual(expect.arrayContaining([deniedTicket, scheduledComment, deletedComment, deniedParentComment, deletedParentComment, foreignTenantComment]));
    expect(compiled.totalCount).toBe(3);
    expect(compiled.groups.ticket).toBe(1);
    expect(compiled.groups.ticket_comment).toBe(2);
    });
  }, 60_000);

  it('enforces requester audience and portal client scope in compiled PostgreSQL search', async () => {
    await runWithTenant(ctx.tenantId, async () => {
      const portalPrincipal = await resolveSearchAclPrincipal(db, portalUser, { mode: 'scoped', clientIds: [allowedClient] });
      const assertFound = async (reader: any, query: string, ticketIds: string[], commentIds: string[]) => {
        const input = { query, types: ['ticket', 'ticket_comment'] as const };
        const results = await Promise.all([
          runAppSearch(db, ctx.tenantId, reader, { ...input, types: [...input.types], limit: 10 }, SEARCH_INDEX),
          runAppTypeahead(db, ctx.tenantId, reader, { ...input, types: [...input.types] }, SEARCH_INDEX),
        ]);
        for (const result of results) {
          expect(result.results.map(({ id }) => id).sort()).toEqual([...ticketIds, ...commentIds].sort());
          expect(result.groups.ticket).toBe(ticketIds.length);
          expect(result.groups.ticket_comment).toBe(commentIds.length);
          expect(result.totalCount).toBe(ticketIds.length + commentIds.length);
          expect(result.nextCursor).toBeUndefined();
        }
      };
      await assertFound(portalUser, 'needle', [allowedTicket], [publicComment]);
      // The private comment's index row is marked public; only the live check keeps it out of the counts.
      await expect(db(SEARCH_TABLE).where({ object_id: privateComment }).first('is_internal_only'))
        .resolves.toEqual({ is_internal_only: false });
      await assertFound(portalUser, PRIVATE_WORD, [], []);
      await assertFound(ctx.user, PRIVATE_WORD, [], [privateComment]);
    });
  }, 60_000);

  it('keeps portal contact and board narrowing ahead of full-search and typeahead counts', async () => {
    await runWithTenant(ctx.tenantId, async () => {
      const groupId = randomUUID();
      await tenantDb(db, ctx.tenantId).table('client_portal_visibility_groups').insert({
        tenant: ctx.tenantId, group_id: groupId, client_id: allowedClient, name: 'Search own contact', ticket_scope: 'contact',
      });
      await tenantDb(db, ctx.tenantId).table('client_portal_visibility_group_boards').insert({
        tenant: ctx.tenantId, group_id: groupId, board_id: fixture.boardId,
      });
      await tenantDb(db, ctx.tenantId).table('contacts').where({ contact_name_id: fixture.contactId })
        .update({ is_client_admin: false });
      await setContactGroups(db, ctx.tenantId, fixture.contactId, groupId);
      const assertVisible = async (expectedIds: string[]) => {
        const input = { query: 'needle', types: ['ticket', 'ticket_comment'] as const };
        const results = await Promise.all([
          runAppSearch(db, ctx.tenantId, portalUser, { ...input, types: [...input.types], limit: 10 }, SEARCH_INDEX),
          runAppTypeahead(db, ctx.tenantId, portalUser, { ...input, types: [...input.types] }, SEARCH_INDEX),
        ]);
        for (const result of results) {
          expect(result.results.map(row => row.id).sort()).toEqual([...expectedIds].sort());
          expect(result.totalCount).toBe(expectedIds.length);
          expect(result.groups.ticket).toBe(expectedIds.includes(allowedTicket) ? 1 : 0);
          expect(result.groups.ticket_comment).toBe(expectedIds.includes(publicComment) ? 1 : 0);
        }
      };
      await assertVisible([]); // Same client and board, but another contact's ticket.
      await tenantDb(db, ctx.tenantId).table('tickets').where({ ticket_id: allowedTicket }).update({ contact_name_id: fixture.contactId });
      await assertVisible([allowedTicket, publicComment]);
      await tenantDb(db, ctx.tenantId).table('client_portal_visibility_group_boards').where({ group_id: groupId }).delete();
      await assertVisible([]); // Own contact, but outside the contact's visible boards.
    });
  }, 60_000);

  it('matches evaluator decisions when the resolved policy is unrestricted', async () => {
    await runWithTenant(ctx.tenantId, async () => {
      await tenantDb(db, ctx.tenantId).table('authorization_bundle_assignments')
        .where({ target_type: 'user', target_id: ctx.user.user_id }).delete();
      const principal = await resolveSearchAclPrincipal(db, ctx.user, { mode: 'all' });
      const readableByEvaluator = await Promise.all([allowedTicket, deniedTicket].map(async (ticketId) => {
        try {
          await authorizeTicketRecordAccess({ trx: db, tenant: ctx.tenantId, user: ctx.user, ticketId, action: 'read' });
          return ticketId;
        } catch {
          return null;
        }
      }));
      expect(readableByEvaluator.filter(Boolean)).toEqual([allowedTicket, deniedTicket]);
      const result = await runAppSearch(db, ctx.tenantId, ctx.user, { query: 'needle', types: ['ticket', 'ticket_comment'] as any, limit: 10 }, SEARCH_INDEX);
      expect(result.results.map(({ id }) => id)).toEqual(expect.arrayContaining([allowedTicket, deniedTicket, publicComment, privateComment, deniedParentComment]));
      expect(result.totalCount).toBe(5);
    });
  }, 60_000);

  it('uses the complete record policy in batched fallback for unsupported constraints', async () => {
    await runWithTenant(ctx.tenantId, async () => {
    await tenantDb(db, ctx.tenantId).table('authorization_bundle_rules')
      .where({ rule_id: bundleRuleId })
      .update({ constraint_key: 'future_ticket_visibility' });
    const principal = await resolveSearchAclPrincipal(db, ctx.user, { mode: 'all' });

    const result = await runAppSearch(db, ctx.tenantId, ctx.user, { query: 'needle', types: ['ticket', 'ticket_comment'] as any, limit: 10 }, SEARCH_INDEX);
    expect(result.results.map(({ id }) => id)).toEqual(expect.arrayContaining([allowedTicket, publicComment, privateComment]));
    expect(result.results.map(({ id }) => id)).not.toEqual(expect.arrayContaining([deniedTicket, scheduledComment, deletedComment]));
    expect(result.totalCount).toBe(3);
    });
  }, 60_000);

  it.each([
    ['own', ['enteredByMe']],
    ['assigned', ['assignedToMe']],
    ['managed', ['assignedToReport']],
    ['own_or_assigned', ['enteredByMe', 'assignedToMe']],
    ['own_or_managed', ['enteredByMe', 'assignedToReport']],
    ['same_team', ['myTeam']],
  ])('applies the %s relationship rule to app search and typeahead rows and counts', async (templateKey, readable) => {
    await runWithTenant(ctx.tenantId, async () => {
      const tenant = ctx.tenantId;
      const userId = ctx.user.user_id;
      const reportId = await createUser(db, tenant);
      const strangerId = await createUser(db, tenant);
      await tenantDb(db, tenant).table('users').where({ user_id: reportId }).update({ reports_to: userId });
      const createTeam = async (memberId: string) => {
        const teamId = randomUUID();
        await tenantDb(db, tenant).table('teams').insert({ tenant, team_id: teamId, team_name: `Search team ${teamId}`, manager_id: memberId });
        await tenantDb(db, tenant).table('team_members').insert({ tenant, team_id: teamId, user_id: memberId });
        return teamId;
      };
      const overrides: Record<string, Record<string, unknown>> = {
        enteredByMe: { entered_by: userId },
        assignedToMe: { assigned_to: userId },
        assignedToReport: { assigned_to: reportId },
        unrelated: {},
        unassigned: { assigned_to: null },
        myTeam: { assigned_team_id: await createTeam(userId) },
        otherTeam: { assigned_team_id: await createTeam(strangerId) },
      };

      await db(SEARCH_TABLE).delete();
      const seeded: Record<string, string[]> = {};
      for (const [key, override] of Object.entries(overrides)) {
        const ticketId = await insertTicket(db, fixture, { entered_by: strangerId, assigned_to: strangerId, ...override });
        const commentIds = [
          await insertResolutionComment(db, fixture, ticketId, { is_internal: false, publish_state: 'published' }),
          await insertResolutionComment(db, fixture, ticketId, { is_internal: true, publish_state: 'published' }),
        ];
        seeded[key] = [ticketId, ...commentIds];
        await db(SEARCH_TABLE).insert(seeded[key].map((objectId) => ({
          tenant,
          object_type: objectId === ticketId ? 'ticket' : 'ticket_comment',
          object_id: objectId,
          required_permission: 'ticket:read',
          client_scope_id: fixture.clientId,
          title: `Needle marker${key.toLowerCase()}`,
          url: `/search/${objectId}`,
          source_updated_at: '2026-01-01T00:00:00.000Z',
          body: 'needle source',
          search_vector: db.raw("to_tsvector('english', 'needle source')"),
        })));
      }

      await tenantDb(db, tenant).table('authorization_bundle_assignments').where({ target_id: userId }).delete();
      const bundle = await createAuthorizationBundle(db, { tenant, name: `Search ${templateKey} ${randomUUID()}`, actorUserId: userId });
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType: 'ticket', action: 'read', templateKey: templateKey as any, actorUserId: userId,
      });
      await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: userId });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: userId });

      const expectedIds = readable.flatMap((key) => seeded[key]).sort();
      const input = { query: 'needle', types: ['ticket', 'ticket_comment'] as any };
      const readers = [
        (cursor?: string) => runAppSearch(db, tenant, ctx.user, { ...input, limit: 25, cursor }, SEARCH_INDEX),
        (cursor?: string) => runAppTypeahead(db, tenant, ctx.user, { ...input, cursor }, SEARCH_INDEX),
      ];
      for (const read of readers) {
        const ids: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await read(cursor);
          expect(page.totalCount).toBe(expectedIds.length);
          expect(page.groups.ticket).toBe(readable.length);
          expect(page.groups.ticket_comment).toBe(readable.length * 2);
          for (const key of Object.keys(overrides).filter((candidate) => !readable.includes(candidate))) {
            expect(JSON.stringify(page)).not.toContain(`marker${key.toLowerCase()}`);
          }
          ids.push(...page.results.map((row) => row.id));
          cursor = page.nextCursor;
        } while (cursor && ids.length <= expectedIds.length);
        expect(ids.sort()).toEqual(expectedIds);
      }
    });
  }, 60_000);

  it('fails closed when policy resolution rejects', async () => {
    await runWithTenant(ctx.tenantId, async () => {
    const bundleService = await import('@alga-psa/authorization/bundles/service');
    const resolver = vi.spyOn(bundleService, 'resolveBundleNarrowingRulesForEvaluation').mockRejectedValue(new Error('resolver unavailable'));
    try {
      await expect(runAppSearch(db, ctx.tenantId, ctx.user, { query: 'needle', types: ['ticket', 'ticket_comment'] as any, limit: 10 }, SEARCH_INDEX)).rejects.toThrow('resolver unavailable');
    } finally {
      resolver.mockRestore();
    }
    });
  }, 60_000);
});
