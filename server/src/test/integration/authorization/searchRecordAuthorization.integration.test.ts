/**
 * Record-level authorization, pre-ranking field redaction, portal ticket visibility,
 * REST act-as & API-key bundle enforcement, smart search, and chat search parity.
 *
 * Covers: T004, T005, T007, T010, T011, T013, T017, T018, T019, T020.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { TestContext } from '../../../../test-utils/testContext';
import { createClient, createUser } from '../../../../test-utils/testDataFactory';

const dbMocks = vi.hoisted(() => ({ knex: undefined as unknown }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return { ...actual, createTenantKnex: async () => ({ knex: dbMocks.knex, tenant: undefined }) };
});

vi.mock('../../../lib/db/db', () => ({
  getConnection: async () => dbMocks.knex,
}));

import { runWithTenant, tenantDb } from '@alga-psa/db';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  registerBuiltinRuleResolver,
  unregisterBuiltinRuleResolver,
} from '@alga-psa/authorization/kernel';
import { getIndexer } from '@alga-psa/search';
import {
  prepareSearchVisibility,
  prepareTicketCommentAdmission,
  verifyResultVisibility,
  visibleCommentsForReader,
} from '@alga-psa/search/acl';
import { buildAuthorizedSearchIndex } from '@alga-psa/search/authorizedRelation';
import { runSearchPage } from '@alga-psa/search/query';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import {
  resolveSearchPrincipal,
  runAppSearch,
  runAppTypeahead,
  type SearchPrincipalInput,
} from '@alga-psa/search/runAppSearch';
import type { IUserWithRoles, SearchObjectType } from '@alga-psa/types';
import { authorizeAndRedactDocuments } from '@alga-psa/shared/lib/documentAuthorization';
import { ApiSearchController } from '../../../lib/api/controllers/ApiSearchController';
import { loadTicketCandidates } from '../../../../../ee/server/src/services/smartSearch/entities/ticket';
import { loadProjectCandidates } from '../../../../../ee/server/src/services/smartSearch/entities/project';
import { ChatCompletionsService } from '../../../../../ee/server/src/services/chatCompletionsService';

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 900_000;

const ALL_MSP_PERMISSIONS = [
  ['client', 'read'],
  ['contact', 'read'],
  ['ticket', 'read'],
  ['project', 'read'],
  ['asset', 'read'],
  ['document', 'read'],
  ['invoice', 'read'],
  ['interaction', 'read'],
  ['user_schedule', 'read'],
  ['time', 'read'],
] as const;

describe('search record-level authorization, redaction, portal visibility & REST principals', () => {
  let ctx: TestContext;
  let db: Knex;
  let tenant: string;
  let clientA: string;
  let clientB: string;
  let boardA: string;
  let boardB: string;
  let projectStatusId: string;

  beforeAll(async () => {
    ctx = await helpers.beforeAll({
      cleanupTables: [
        'authorization_bundle_assignments',
        'authorization_bundle_rules',
        'authorization_bundle_revisions',
        'authorization_bundles',
        'user_roles',
        'role_permissions',
        'roles',
        'permissions',
      ],
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await helpers.afterAll();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ctx = await helpers.beforeEach();
    db = ctx.db;
    dbMocks.knex = db;
    tenant = ctx.tenantId;
    clientA = await createClient(db, tenant, 'Alpha Record Client');
    clientB = await createClient(db, tenant, 'Bravo Record Client');
    boardA = randomUUID();
    boardB = randomUUID();
    await insertRow('boards', { board_id: boardA, board_name: 'Alpha Board', client_portal_visible: true });
    await insertRow('boards', { board_id: boardB, board_name: 'Bravo Board', client_portal_visible: true });
    const existingProjStatus = await table('statuses').where({ status_type: 'project' }).first<{ status_id: string }>('status_id');
    projectStatusId = existingProjStatus?.status_id ?? randomUUID();
    if (!existingProjStatus) {
      await insertRow('statuses', {
        status_id: projectStatusId,
        name: `ProjActive-${projectStatusId.slice(0, 6)}`,
        status_type: 'project',
        order_number: 999,
      });
    }
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await helpers.afterEach();
  }, HOOK_TIMEOUT);

  const table = (name: string) => tenantDb(db, tenant).table(name);
  const insertRow = (name: string, row: Record<string, unknown>) => db(name).insert({ tenant, ...row });

  async function seedUser(
    label: string,
    perms: ReadonlyArray<readonly [string, string]>,
    options: { userType?: 'internal' | 'client' | 'service'; clientId?: string; contactId?: string } = {},
  ): Promise<IUserWithRoles> {
    const userType = options.userType ?? 'internal';
    // CE test template DB constrains users.user_type to ('internal', 'client'); service principals
    // share the exact same MSP authorization path (`isMspPrincipalUserType`).
    const dbUserType = userType === 'service' ? 'internal' : userType;
    const userId = await createUser(db, tenant, { first_name: label, user_type: dbUserType });
    const isClient = userType === 'client';
    const roleId = randomUUID();
    await insertRow('roles', {
      role_id: roleId,
      role_name: `${label}-role-${roleId.slice(0, 6)}`,
      msp: !isClient,
      client: isClient,
    });
    for (const [resource, action] of perms) {
      const permissionId = randomUUID();
      await insertRow('permissions', {
        permission_id: permissionId,
        resource,
        action,
        msp: !isClient,
        client: isClient,
      });
      await insertRow('role_permissions', { role_id: roleId, permission_id: permissionId });
    }
    await insertRow('user_roles', { user_id: userId, role_id: roleId });
    const row = await table('users').where({ user_id: userId }).first();
    return {
      ...row,
      ...(options.clientId ? { clientId: options.clientId } : {}),
      ...(options.contactId ? { contact_id: options.contactId } : {}),
      roles: [{ role_id: roleId }],
    } as unknown as IUserWithRoles;
  }

  async function assignBundle(
    targetType: 'user' | 'api_key',
    targetId: string,
    rules: Array<{
      resourceType: string;
      templateKey: string;
      constraintKey?: string | null;
      config?: Record<string, unknown>;
    }>,
    baseline: 'open' | 'closed' = 'open',
  ): Promise<void> {
    const created = await createAuthorizationBundle(db, {
      tenant,
      name: `Bundle-${randomUUID().slice(0, 8)}`,
      actorUserId: ctx.user.user_id,
    });
    for (const rule of rules) {
      await upsertBundleRule(db, {
        tenant,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        action: 'read',
        actorUserId: ctx.user.user_id,
        ...rule,
      });
    }
    await publishBundleRevision(db as any, {
      tenant,
      bundleId: created.bundleId,
      revisionId: created.revisionId,
      actorUserId: ctx.user.user_id,
      baseline,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: created.bundleId,
      targetType,
      targetId,
      actorUserId: ctx.user.user_id,
    });
  }

  async function indexEntity(objectType: SearchObjectType, id: string): Promise<void> {
    const doc = await getIndexer(objectType)!.loadOne(db, tenant, id);
    expect(doc, `indexer returned doc for ${objectType}:${id}`).not.toBeNull();
    await upsertSearchDoc(db, doc!);
  }

  async function callRestSearch(
    context: { user: IUserWithRoles; apiKeyId?: string | null; viaPrincipalUserId?: string | null },
    params: { query: string; types?: SearchObjectType[]; limit?: number },
  ) {
    const controller = new ApiSearchController();
    const qs = new URLSearchParams({ query: params.query });
    if (params.types && params.types.length > 0) qs.set('types', params.types.join(','));
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    const req = new NextRequest(`http://localhost:3000/api/v1/search?${qs.toString()}`, {
      headers: { 'x-api-key': 'test-key' },
    });
    vi.spyOn(controller as any, 'authenticate').mockResolvedValue(
      Object.assign(req, {
        context: {
          tenant,
          user: context.user,
          apiKeyId: context.apiKeyId ?? null,
          viaPrincipalUserId: context.viaPrincipalUserId ?? null,
        },
      }),
    );
    const response = await controller.search()(req);
    expect(response.status).toBe(200);
    const body = await response.json();
    return body.data as {
      results: Array<{ type: SearchObjectType; id: string; title: string; subtitle?: string; snippet?: string }>;
      groups: Record<SearchObjectType, number>;
      totalCount: number;
    };
  }

  it('T004 & T013 ticket and ticket_comment bundle rules + field redaction filter pre-ranking with zero acl_drift', async () => {
    const commonTerm = 'ticketredactioncommontoken';
    const redactedTitleSecret = 'secretredactedtickettitlexyz';

    const tech = await seedUser('tech-t004', ALL_MSP_PERMISSIONS);
    const unredactedTech = await seedUser('tech-unredacted', ALL_MSP_PERMISSIONS);

    const visibleTicketId = randomUUID();
    const hiddenBoardTicketId = randomUUID();
    const hiddenClientTicketId = randomUUID();
    const visibleCommentId = randomUUID();
    const hiddenCommentId = randomUUID();

    await insertRow('tickets', {
      ticket_id: visibleTicketId,
      ticket_number: `T4-1001`,
      title: `${redactedTitleSecret} visible ticket`,
      client_id: clientA,
      board_id: boardA,
    });
    await insertRow('tickets', {
      ticket_id: hiddenBoardTicketId,
      ticket_number: `T4-1002`,
      title: `${commonTerm} wrong board ticket`,
      client_id: clientA,
      board_id: boardB,
    });
    await insertRow('tickets', {
      ticket_id: hiddenClientTicketId,
      ticket_number: `T4-1003`,
      title: `${commonTerm} wrong client ticket`,
      client_id: clientB,
      board_id: boardA,
    });

    const threadVis = randomUUID();
    await insertRow('comment_threads', {
      thread_id: threadVis,
      ticket_id: visibleTicketId,
      root_comment_id: visibleCommentId,
      is_internal: false,
      collaboration_audience: 'requester',
    });
    await insertRow('comments', {
      comment_id: visibleCommentId,
      ticket_id: visibleTicketId,
      thread_id: threadVis,
      user_id: tech.user_id,
      note: `${commonTerm} visible ticket comment body`,
      is_internal: false,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'published',
    });

    const threadHid = randomUUID();
    await insertRow('comment_threads', {
      thread_id: threadHid,
      ticket_id: hiddenBoardTicketId,
      root_comment_id: hiddenCommentId,
      is_internal: false,
      collaboration_audience: 'requester',
    });
    await insertRow('comments', {
      comment_id: hiddenCommentId,
      ticket_id: hiddenBoardTicketId,
      thread_id: threadHid,
      user_id: tech.user_id,
      note: `${commonTerm} hidden board comment body`,
      is_internal: false,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'published',
    });

    await indexEntity('ticket', visibleTicketId);
    await indexEntity('ticket', hiddenBoardTicketId);
    await indexEntity('ticket', hiddenClientTicketId);
    await indexEntity('ticket_comment', visibleCommentId);
    await indexEntity('ticket_comment', hiddenCommentId);

    // Restrict tech to clientA + boardA AND redact ticket `title`!
    await assignBundle('user', tech.user_id, [
      { resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      {
        resourceType: 'ticket',
        templateKey: 'selected_boards',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedBoardIds: [boardA], redactedFields: ['title'] },
      },
    ]);

    const captureMessage = vi.fn();
    const prevSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };

    try {
      // Searching the redacted title term returns ZERO hits and ZERO counts (both ticket and ticket_comment).
      const secretSearch = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, tech, { query: redactedTitleSecret, types: ['ticket', 'ticket_comment'], limit: 50 }),
      );
      expect(secretSearch.results).toEqual([]);
      expect(secretSearch.groups.ticket).toBe(0);
      expect(secretSearch.groups.ticket_comment).toBe(0);
      expect(secretSearch.totalCount).toBe(0);

      // Unredacted tech still finds the ticket by its title.
      const unredactedSearch = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, unredactedTech, { query: redactedTitleSecret, types: ['ticket'], limit: 50 }),
      );
      expect(unredactedSearch.results.map((r) => r.id)).toEqual([visibleTicketId]);

      // A redacted ticket exposes no comment body, so a body term matches nothing for this reader.
      const bodySearch = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, tech, { query: commonTerm, types: ['ticket', 'ticket_comment'], limit: 50 }),
      );
      expect(bodySearch.results).toEqual([]);
      expect(bodySearch.totalCount).toBe(0);

      // Positive control: the same client and board scope without redaction finds ONLY the visible comment.
      const scopedTech = await seedUser('tech-t004-scoped', ALL_MSP_PERMISSIONS);
      await assignBundle('user', scopedTech.user_id, [
        { resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
        { resourceType: 'ticket', templateKey: 'selected_boards', config: { selectedBoardIds: [boardA] } },
      ]);
      const scopedSearch = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, scopedTech, { query: commonTerm, types: ['ticket', 'ticket_comment'], limit: 50 }),
      );
      expect(scopedSearch.results.map((r) => r.id)).toEqual([visibleCommentId]);
      expect(scopedSearch.groups.ticket).toBe(0);
      expect(scopedSearch.groups.ticket_comment).toBe(1);
      expect(scopedSearch.totalCount).toBe(1);

      // The redacting reader still finds the comment row by ticket number, and it NEVER restores the title.
      const numberSearch = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, tech, { query: 'T4-1001', types: ['ticket', 'ticket_comment'], limit: 50 }),
      );
      expect(numberSearch.results.map((r) => r.id).sort()).toEqual([visibleTicketId, visibleCommentId].sort());
      for (const row of numberSearch.results) {
        expect(row.title).not.toContain(redactedTitleSecret);
        expect(row.subtitle ?? '').not.toContain(redactedTitleSecret);
        expect(row.snippet ?? '').not.toContain(redactedTitleSecret);
        expect(row.snippet ?? '').not.toContain('comment body');
      }

      // T013: Zero search.acl_drift telemetry emitted.
      expect(captureMessage).not.toHaveBeenCalledWith('search.acl_drift', expect.anything());
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = prevSentry;
    }
  }, HOOK_TIMEOUT);

  it('T005 enforces client-portal contact-scoped ticket visibility and board visibility groups before ranking and counts', async () => {
    const portalTicketTerm = 'portalcontactvisibilitytoken';
    const ownContactId = randomUUID();
    const otherContactId = randomUUID();
    const visGroupId = randomUUID();

    // Visibility group: contact-scoped tickets, Board A only.
    await insertRow('client_portal_visibility_groups', {
      group_id: visGroupId,
      client_id: clientA,
      name: 'Contact Scoped Board A Only',
      ticket_scope: 'contact',
      asset_scope: 'client',
      project_scope: 'client',
    });
    await insertRow('client_portal_visibility_group_boards', {
      group_id: visGroupId,
      board_id: boardA,
    });
    await insertRow('contacts', {
      contact_name_id: ownContactId,
      full_name: 'Portal Own Contact',
      client_id: clientA,
      is_client_admin: false,
      contact_kind: 'person',
    });
    await insertRow('client_portal_visibility_group_contacts', {
      group_id: visGroupId,
      contact_name_id: ownContactId,
    });
    await insertRow('contacts', {
      contact_name_id: otherContactId,
      full_name: 'Portal Other Contact',
      client_id: clientA,
      is_client_admin: false,
      contact_kind: 'person',
    });

    const portalUser = await seedUser('portal-t005', [['ticket', 'read']], {
      userType: 'client',
      clientId: clientA,
      contactId: ownContactId,
    });

    // 1. Visible: same client, own contact, Board A
    const visibleTicket = randomUUID();
    // 2. Hidden same-client: OTHER contact on Board A
    const otherContactTicket = randomUUID();
    // 3. Hidden same-client: own contact on Board B (not in visibility group)
    const wrongBoardTicket = randomUUID();
    // 4. Hidden: no-client ticket
    const noClientTicket = randomUUID();

    await insertRow('tickets', {
      ticket_id: visibleTicket,
      ticket_number: 'P5-1',
      title: `${portalTicketTerm} own boardA`,
      client_id: clientA,
      board_id: boardA,
      contact_name_id: ownContactId,
    });
    await insertRow('tickets', {
      ticket_id: otherContactTicket,
      ticket_number: 'P5-2',
      title: `${portalTicketTerm} other contact boardA`,
      client_id: clientA,
      board_id: boardA,
      contact_name_id: otherContactId,
    });
    await insertRow('tickets', {
      ticket_id: wrongBoardTicket,
      ticket_number: 'P5-3',
      title: `${portalTicketTerm} own boardB`,
      client_id: clientA,
      board_id: boardB,
      contact_name_id: ownContactId,
    });
    // Seed legacy index row for a clientless ticket (tickets.client_id is NOT NULL in schema,
    // so NULL client_scope_id can only occur in legacy/unbackfilled index rows).
    await upsertSearchDoc(db, {
      tenant,
      objectType: 'ticket',
      objectId: noClientTicket,
      title: `${portalTicketTerm} no client`,
      url: `/msp/tickets/${noClientTicket}`,
      acl: { requiredPermission: 'ticket:read', clientScopeId: undefined },
      sourceUpdatedAt: new Date(),
    });

    // Public comments on visible vs hidden tickets
    const visibleComment = randomUUID();
    const hiddenOtherContactComment = randomUUID();
    const hiddenBoardComment = randomUUID();
    for (const [cid, tid, text] of [
      [visibleComment, visibleTicket, `${portalTicketTerm} visible reply`],
      [hiddenOtherContactComment, otherContactTicket, `${portalTicketTerm} hidden other contact reply`],
      [hiddenBoardComment, wrongBoardTicket, `${portalTicketTerm} hidden boardB reply`],
    ] as const) {
      const thId = randomUUID();
      await insertRow('comment_threads', {
        thread_id: thId,
        ticket_id: tid,
        root_comment_id: cid,
        is_internal: false,
        collaboration_audience: 'requester',
      });
      await insertRow('comments', {
        comment_id: cid,
        ticket_id: tid,
        thread_id: thId,
        user_id: ctx.user.user_id,
        note: text,
        is_internal: false,
        is_resolution: false,
        is_system_generated: false,
        publish_state: 'published',
      });
    }

    for (const tid of [visibleTicket, otherContactTicket, wrongBoardTicket]) {
      await indexEntity('ticket', tid);
    }
    for (const cid of [visibleComment, hiddenOtherContactComment, hiddenBoardComment]) {
      await indexEntity('ticket_comment', cid);
    }

    const res = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: portalTicketTerm, types: ['ticket', 'ticket_comment'], limit: 50 }),
    );
    expect(new Set(res.results.map((r) => r.id))).toEqual(new Set([visibleTicket, visibleComment]));
    expect(res.groups.ticket).toBe(1);
    expect(res.groups.ticket_comment).toBe(1);
    expect(res.totalCount).toBe(2);

    // Typeahead agrees exactly with full search counts and visibility.
    const typeahead = await runWithTenant(tenant, () =>
      runAppTypeahead(db, tenant, portalUser, { query: portalTicketTerm, types: ['ticket', 'ticket_comment'] }),
    );
    expect(new Set(typeahead.results.map((r) => r.id))).toEqual(new Set([visibleTicket, visibleComment]));
    expect(typeahead.totalCount).toBe(2);
  }, HOOK_TIMEOUT);

  it('T007 & T017 enforces assigned/own rules across ticket, project (+ descendants), asset, and document (+ linked-asset documents) identically via server action and REST', async () => {
    const term = 'assignedownrecordterm';
    const tech = await seedUser('tech-t007', ALL_MSP_PERMISSIONS);
    const otherTech = await seedUser('other-t007', ALL_MSP_PERMISSIONS);

    // Tickets (assigned) + comments
    const myTicket = randomUUID();
    const otherTicket = randomUUID();
    const myTicketComment = randomUUID();
    const otherTicketComment = randomUUID();
    await insertRow('tickets', { ticket_id: myTicket, ticket_number: 'A7-1', title: `${term} my ticket`, client_id: clientA, board_id: boardA, assigned_to: tech.user_id });
    await insertRow('tickets', { ticket_id: otherTicket, ticket_number: 'A7-2', title: `${term} other ticket`, client_id: clientA, board_id: boardA, assigned_to: otherTech.user_id });
    for (const [cid, tid] of [[myTicketComment, myTicket], [otherTicketComment, otherTicket]] as const) {
      const thId = randomUUID();
      await insertRow('comment_threads', { thread_id: thId, ticket_id: tid, root_comment_id: cid, is_internal: false, collaboration_audience: 'requester' });
      await insertRow('comments', { comment_id: cid, ticket_id: tid, thread_id: thId, user_id: tech.user_id, note: `${term} comment`, is_internal: false, is_resolution: false, is_system_generated: false, publish_state: 'published' });
    }

    // Projects (assigned) + phase + task + task_comment
    const myProject = randomUUID();
    const otherProject = randomUUID();
    const myPhase = randomUUID();
    const otherPhase = randomUUID();
    const myTask = randomUUID();
    const otherTask = randomUUID();
    const myTaskComment = randomUUID();
    const otherTaskComment = randomUUID();
    for (const [pid, phId, tId, tcId, assignee, num] of [
      [myProject, myPhase, myTask, myTaskComment, tech.user_id, 'P7-1'],
      [otherProject, otherPhase, otherTask, otherTaskComment, otherTech.user_id, 'P7-2'],
    ] as const) {
      await insertRow('projects', { project_id: pid, project_number: num, project_name: `${term} proj ${num}`, status: projectStatusId, wbs_code: `WBS-${pid.slice(0, 8)}`, client_id: clientA, assigned_to: assignee });
      await insertRow('project_phases', { phase_id: phId, project_id: pid, phase_name: `${term} phase ${num}`, status: 'active', order_number: 1, wbs_code: '1.1' });
      await insertRow('project_tasks', { task_id: tId, phase_id: phId, task_name: `${term} task ${num}`, wbs_code: '1.1.1', task_type_key: 'task' });
      const thId = randomUUID();
      await insertRow('comment_threads', { thread_id: thId, project_task_id: tId, root_comment_id: tcId, is_internal: true });
      await insertRow('project_task_comments', { task_comment_id: tcId, task_id: tId, thread_id: thId, user_id: tech.user_id, author_type: 'internal', note: `${term} tc ${num}`, markdown_content: `${term} tc ${num}` });
    }

    // Assets (assigned via asset_associations entity_type='user')
    const myAsset = randomUUID();
    const otherAsset = randomUUID();
    await insertRow('assets', { asset_id: myAsset, asset_tag: 'AST7-1', name: `${term} my asset`, status: 'active', asset_type: 'workstation', client_id: clientA, ownership: 'client' });
    await insertRow('assets', { asset_id: otherAsset, asset_tag: 'AST7-2', name: `${term} other asset`, status: 'active', asset_type: 'workstation', client_id: clientA, ownership: 'client' });
    await insertRow('asset_associations', { asset_id: myAsset, entity_id: tech.user_id, entity_type: 'user', relationship_type: 'assigned', created_by: ctx.user.user_id });
    await insertRow('asset_associations', { asset_id: otherAsset, entity_id: otherTech.user_id, entity_type: 'user', relationship_type: 'assigned', created_by: ctx.user.user_id });

    // Documents (own + linked-asset documents!)
    const myDoc = randomUUID();
    const otherDoc = randomUUID();
    const docOnDeniedAsset = randomUUID();
    const docOnAllowedAsset = randomUUID();
    for (const [docId, creator, name] of [
      [myDoc, tech.user_id, `${term} my doc`],
      [otherDoc, otherTech.user_id, `${term} other doc`],
      [docOnDeniedAsset, tech.user_id, `${term} doc linked to denied asset`],
      [docOnAllowedAsset, tech.user_id, `${term} doc linked to allowed asset`],
    ] as const) {
      await insertRow('documents', { document_id: docId, document_name: name, user_id: creator, created_by: creator, is_client_visible: true });
      await insertRow('document_associations', { association_id: randomUUID(), document_id: docId, entity_id: clientA, entity_type: 'client' });
    }
    await insertRow('document_associations', { association_id: randomUUID(), document_id: docOnDeniedAsset, entity_id: otherAsset, entity_type: 'asset' });
    await insertRow('document_associations', { association_id: randomUUID(), document_id: docOnAllowedAsset, entity_id: myAsset, entity_type: 'asset' });

    for (const [type, id] of [
      ['ticket', myTicket], ['ticket', otherTicket],
      ['ticket_comment', myTicketComment], ['ticket_comment', otherTicketComment],
      ['project', myProject], ['project', otherProject],
      ['project_phase', myPhase], ['project_phase', otherPhase],
      ['project_task', myTask], ['project_task', otherTask],
      ['project_task_comment', myTaskComment], ['project_task_comment', otherTaskComment],
      ['asset', myAsset], ['asset', otherAsset],
      ['document', myDoc], ['document', otherDoc],
      ['document', docOnDeniedAsset], ['document', docOnAllowedAsset],
    ] as const) {
      await indexEntity(type, id);
    }

    await assignBundle('user', tech.user_id, [
      { resourceType: 'ticket', templateKey: 'assigned' },
      { resourceType: 'project', templateKey: 'assigned' },
      { resourceType: 'asset', templateKey: 'assigned' },
      { resourceType: 'document', templateKey: 'own' },
    ]);

    const searchTypes: SearchObjectType[] = [
      'ticket', 'ticket_comment', 'project', 'project_phase', 'project_task', 'project_task_comment', 'asset', 'document',
    ];
    const expectedAllowed = new Set([
      myTicket, myTicketComment, myProject, myPhase, myTask, myTaskComment, myAsset, myDoc, docOnAllowedAsset,
    ]);
    const expectedDenied = [
      otherTicket, otherTicketComment, otherProject, otherPhase, otherTask, otherTaskComment, otherAsset, otherDoc, docOnDeniedAsset,
    ];

    // Server action path (runAppSearch)
    const actionRes = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, tech, { query: term, types: searchTypes, limit: 100 }),
    );
    expect(new Set(actionRes.results.map((r) => r.id))).toEqual(expectedAllowed);
    for (const deniedId of expectedDenied) {
      expect(actionRes.results.some((r) => r.id === deniedId), `denied ${deniedId} leaked`).toBe(false);
    }
    expect(actionRes.totalCount).toBe(expectedAllowed.size);

    // REST path (GET /api/v1/search) produces IDENTICAL results and counts
    const restRes = await callRestSearch({ user: tech }, { query: term, types: searchTypes, limit: 100 });
    expect(restRes.results.map((r) => `${r.type}:${r.id}`).sort()).toEqual(
      actionRes.results.map((r) => `${r.type}:${r.id}`).sort(),
    );
    expect(restRes.groups).toEqual(actionRes.groups);
    expect(restRes.totalCount).toBe(actionRes.totalCount);
  }, HOOK_TIMEOUT);

  it('T018 applies pre-vector and pre-snippet field redactions for asset, project, and document through both server action and REST', async () => {
    const visibleName = 'redactioncheckvisiblelabel';
    const secretSerial = 'snredactedunique991';
    const secretLoc = 'vaultredactedloc882';
    const secretAttr = 'attrredactedval773';
    const secretProjDesc = 'projectdescredacted664';
    const secretDocContent = 'doccontentredacted555';

    const restricted = await seedUser('tech-t018-redacted', ALL_MSP_PERMISSIONS);
    const unredacted = await seedUser('tech-t018-open', ALL_MSP_PERMISSIONS);

    const assetId = randomUUID();
    await insertRow('assets', {
      asset_id: assetId,
      asset_tag: 'RED18-1',
      name: `${visibleName} Server`,
      serial_number: secretSerial,
      location: secretLoc,
      attributes: JSON.stringify({ rack_label: secretAttr }),
      status: 'active',
      asset_type: 'server',
      client_id: clientA,
      ownership: 'client',
    });

    const projectId = randomUUID();
    await insertRow('projects', {
      project_id: projectId,
      project_number: 'PRJ18-1',
      project_name: `${visibleName} Project`,
      description: `Top secret ${secretProjDesc} budget details`,
      status: projectStatusId,
      wbs_code: `WBS-${projectId.slice(0, 8)}`,
      client_id: clientA,
    });

    const documentId = randomUUID();
    await insertRow('documents', {
      document_id: documentId,
      document_name: `${visibleName} Runbook`,
      content: `Confidential ${secretDocContent} credentials`,
      user_id: restricted.user_id,
      created_by: restricted.user_id,
      is_client_visible: true,
    });
    await insertRow('document_associations', {
      association_id: randomUUID(),
      document_id: documentId,
      entity_id: clientA,
      entity_type: 'client',
    });

    await indexEntity('asset', assetId);
    await indexEntity('project', projectId);
    await indexEntity('document', documentId);

    await assignBundle('user', restricted.user_id, [
      {
        resourceType: 'asset',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['serial_number', 'location', 'attributes'] },
      },
      {
        resourceType: 'project',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['description'] },
      },
      {
        resourceType: 'document',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['content'] },
      },
    ]);

    // 1. Searching each redacted term returns ZERO hits & ZERO counts for restricted user (both action & REST),
    // while unredacted user STILL finds the record!
    for (const [term, type, expectedId] of [
      [secretSerial, 'asset', assetId],
      [secretLoc, 'asset', assetId],
      [secretAttr, 'asset', assetId],
      [secretProjDesc, 'project', projectId],
      [secretDocContent, 'document', documentId],
    ] as const) {
      const actionHidden = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, restricted, { query: term, types: [type], limit: 20 }),
      );
      expect(actionHidden.results, `action must hide redacted term ${term}`).toEqual([]);
      expect(actionHidden.groups[type]).toBe(0);
      expect(actionHidden.totalCount).toBe(0);

      const restHidden = await callRestSearch({ user: restricted }, { query: term, types: [type], limit: 20 });
      expect(restHidden.results, `REST must hide redacted term ${term}`).toEqual([]);
      expect(restHidden.groups[type]).toBe(0);
      expect(restHidden.totalCount).toBe(0);

      const openFound = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, unredacted, { query: term, types: [type], limit: 20 }),
      );
      expect(openFound.results.map((r) => r.id)).toEqual([expectedId]);
    }

    // 2. Searching the unredacted label still finds all 3 records, and NONE of the redacted terms appear in title/subtitle/snippet.
    const actionVisible = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, restricted, { query: visibleName, types: ['asset', 'project', 'document'], limit: 20 }),
    );
    expect(new Set(actionVisible.results.map((r) => r.id))).toEqual(new Set([assetId, projectId, documentId]));
    const restVisible = await callRestSearch({ user: restricted }, { query: visibleName, types: ['asset', 'project', 'document'], limit: 20 });
    expect(new Set(restVisible.results.map((r) => r.id))).toEqual(new Set([assetId, projectId, documentId]));

    for (const res of [actionVisible, restVisible]) {
      for (const row of res.results) {
        const combined = `${row.title} ${row.subtitle ?? ''} ${row.snippet ?? ''}`;
        for (const secret of [secretSerial, secretLoc, secretAttr, secretProjDesc, secretDocContent]) {
          expect(combined).not.toContain(secret);
        }
      }
    }
  }, HOOK_TIMEOUT);

  it('T010 & T019 REST act-as intersects both permissions (zero-grant principal gets nothing) and row scopes in both directions', async () => {
    const term = 'actasintersectiontoken';
    const ticketA = randomUUID();
    const ticketB = randomUUID();
    await insertRow('tickets', { ticket_id: ticketA, ticket_number: 'ACT-A', title: `${term} alpha`, client_id: clientA, board_id: boardA });
    await insertRow('tickets', { ticket_id: ticketB, ticket_number: 'ACT-B', title: `${term} bravo`, client_id: clientB, board_id: boardA });
    await indexEntity('ticket', ticketA);
    await indexEntity('ticket', ticketB);

    const privilegedHuman = await seedUser('human-priv', ALL_MSP_PERMISSIONS);
    const narrowedHuman = await seedUser('human-narrow', ALL_MSP_PERMISSIONS);
    const zeroPermService = await seedUser('svc-zero', [], { userType: 'service' });
    const narrowService = await seedUser('svc-narrow', [['ticket', 'read']], { userType: 'service' });
    const wideService = await seedUser('svc-wide', [['ticket', 'read']], { userType: 'service' });

    await assignBundle('user', narrowService.user_id, [
      { resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);
    await assignBundle('user', narrowedHuman.user_id, [
      { resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    // T010: zero-permission service principal acting as privileged human gets ZERO results & ZERO counts.
    const zeroActAs = await callRestSearch(
      { user: privilegedHuman, viaPrincipalUserId: zeroPermService.user_id },
      { query: term, types: ['ticket'], limit: 20 },
    );
    expect(zeroActAs.results).toEqual([]);
    expect(zeroActAs.groups.ticket).toBe(0);
    expect(zeroActAs.totalCount).toBe(0);

    // Same privileged human directly (user-owned key) receives both tickets.
    const directHuman = await callRestSearch(
      { user: privilegedHuman },
      { query: term, types: ['ticket'], limit: 20 },
    );
    expect(new Set(directHuman.results.map((r) => r.id))).toEqual(new Set([ticketA, ticketB]));
    expect(directHuman.totalCount).toBe(2);

    // T019 direction 1: narrow service principal (client A) acting as wide human (clients A & B) -> client A only.
    const narrowSvcWideHuman = await callRestSearch(
      { user: privilegedHuman, viaPrincipalUserId: narrowService.user_id },
      { query: term, types: ['ticket'], limit: 20 },
    );
    expect(narrowSvcWideHuman.results.map((r) => r.id)).toEqual([ticketA]);
    expect(narrowSvcWideHuman.groups.ticket).toBe(1);
    expect(narrowSvcWideHuman.totalCount).toBe(1);

    // T019 direction 2: wide service principal acting as narrowed human (client A) -> client A only.
    const wideSvcNarrowHuman = await callRestSearch(
      { user: narrowedHuman, viaPrincipalUserId: wideService.user_id },
      { query: term, types: ['ticket'], limit: 20 },
    );
    expect(wideSvcNarrowHuman.results.map((r) => r.id)).toEqual([ticketA]);
    expect(wideSvcNarrowHuman.groups.ticket).toBe(1);
    expect(wideSvcNarrowHuman.totalCount).toBe(1);
  }, HOOK_TIMEOUT);

  it('T011 API-key-assigned restrictive/closed bundle bounds GET /api/v1/search while an unassigned key behaves as the owner', async () => {
    const term = 'apikeybundletoken';
    const ticketA = randomUUID();
    const ticketB = randomUUID();
    await insertRow('tickets', { ticket_id: ticketA, ticket_number: 'KEY-A', title: `${term} alpha`, client_id: clientA, board_id: boardA });
    await insertRow('tickets', { ticket_id: ticketB, ticket_number: 'KEY-B', title: `${term} bravo`, client_id: clientB, board_id: boardA });
    await indexEntity('ticket', ticketA);
    await indexEntity('ticket', ticketB);

    const owner = await seedUser('key-owner', ALL_MSP_PERMISSIONS);
    const restrictedKeyId = randomUUID();
    const unrestrictedKeyId = randomUUID();

    await insertRow('api_keys', {
      api_key_id: restrictedKeyId,
      api_key: `hash-restricted-${restrictedKeyId}`,
      user_id: owner.user_id,
      active: true,
      purpose: 'general',
    });
    await insertRow('api_keys', {
      api_key_id: unrestrictedKeyId,
      api_key: `hash-unrestricted-${unrestrictedKeyId}`,
      user_id: owner.user_id,
      active: true,
      purpose: 'general',
    });

    await assignBundle(
      'api_key',
      restrictedKeyId,
      [{ resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
      'closed',
    );

    const restrictedRes = await callRestSearch(
      { user: owner, apiKeyId: restrictedKeyId },
      { query: term, types: ['ticket', 'client'], limit: 20 },
    );
    expect(restrictedRes.results.map((r) => r.id)).toEqual([ticketA]);
    expect(restrictedRes.groups.ticket).toBe(1);
    expect(restrictedRes.groups.client).toBe(0);
    expect(restrictedRes.totalCount).toBe(1);

    const openRes = await callRestSearch(
      { user: owner, apiKeyId: unrestrictedKeyId },
      { query: term, types: ['ticket'], limit: 20 },
    );
    expect(new Set(openRes.results.map((r) => r.id))).toEqual(new Set([ticketA, ticketB]));
    expect(openRes.totalCount).toBe(2);
  }, HOOK_TIMEOUT);

  it('T020 smart search and chat search tool match full search under closed bundles, act-as, and fail closed on scope fault', async () => {
    const term = 'smartchatparitytoken';
    const ticketA = randomUUID();
    const ticketB = randomUUID();
    const commentA = randomUUID();
    const commentB = randomUUID();
    const projectA = randomUUID();
    const projectB = randomUUID();

    await insertRow('tickets', { ticket_id: ticketA, ticket_number: 'SC-A', title: `${term} alpha`, client_id: clientA, board_id: boardA });
    await insertRow('tickets', { ticket_id: ticketB, ticket_number: 'SC-B', title: `${term} bravo`, client_id: clientB, board_id: boardA });
    for (const [cid, tid, label] of [[commentA, ticketA, 'alpha'], [commentB, ticketB, 'bravo']] as const) {
      const thId = randomUUID();
      await insertRow('comment_threads', { thread_id: thId, ticket_id: tid, root_comment_id: cid, is_internal: false, collaboration_audience: 'requester' });
      await insertRow('comments', { comment_id: cid, ticket_id: tid, thread_id: thId, user_id: ctx.user.user_id, note: `${term} ${label} comment`, is_internal: false, is_resolution: false, is_system_generated: false, publish_state: 'published' });
    }
    await insertRow('projects', { project_id: projectA, project_number: 'SCP-A', project_name: `${term} proj alpha`, status: projectStatusId, wbs_code: `WBS-${projectA.slice(0, 8)}`, client_id: clientA });
    await insertRow('projects', { project_id: projectB, project_number: 'SCP-B', project_name: `${term} proj bravo`, status: projectStatusId, wbs_code: `WBS-${projectB.slice(0, 8)}`, client_id: clientB });

    for (const [type, id] of [
      ['ticket', ticketA], ['ticket', ticketB],
      ['ticket_comment', commentA], ['ticket_comment', commentB],
      ['project', projectA], ['project', projectB],
    ] as const) {
      await indexEntity(type, id);
    }

    const closedUser = await seedUser('chat-closed', ALL_MSP_PERMISSIONS);
    const wideHuman = await seedUser('chat-wide', ALL_MSP_PERMISSIONS);
    const zeroSvc = await seedUser('chat-zero-svc', [], { userType: 'service' });
    await assignBundle(
      'user',
      closedUser.user_id,
      [{ resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
      'closed',
    );

    // 1. Chat search tool under closed bundle matches full search (ticketA + commentA only, no ticketB, no projects).
    const fullClosed = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, closedUser, { query: term, types: ['ticket', 'ticket_comment', 'project'], limit: 20 }),
    );
    const chatClosed = await (ChatCompletionsService as any).searchBusinessData(
      { query: term, types: ['ticket', 'ticket_comment', 'project'], limit: 20 },
      { tenantId: tenant, userId: closedUser.user_id, currentUser: closedUser as unknown as Record<string, unknown> },
    );
    expect(new Set(chatClosed.results.map((r: any) => r.id))).toEqual(new Set(fullClosed.results.map((r) => r.id)));
    expect(new Set(chatClosed.results.map((r: any) => r.id))).toEqual(new Set([ticketA, commentA]));
    expect(chatClosed.totalCount).toBe(2);

    // 2. Chat search tool under act-as with zero-permission service principal returns zero rows.
    const chatActAsZero = await (ChatCompletionsService as any).searchBusinessData(
      { query: term, types: ['ticket', 'project'], limit: 20 },
      {
        tenantId: tenant,
        userId: wideHuman.user_id,
        currentUser: wideHuman as unknown as Record<string, unknown>,
        viaPrincipalUserId: zeroSvc.user_id,
      },
    );
    expect(chatActAsZero.results).toEqual([]);
    expect(chatActAsZero.totalCount).toBe(0);

    // 3. Smart search loads comments bounded by shared principal (ticketB comment excluded for closedUser),
    // and fails closed (returns []) when acting principal is missing/inactive (scope fault).
    const smartCandidates = await runWithTenant(tenant, () =>
      loadTicketCandidates(db as Knex.Transaction, tenant, closedUser, [ticketA, ticketB], new Map([[ticketA, []], [ticketB, []]])),
    );
    const candA = smartCandidates.find((c) => c.id === ticketA);
    const candB = smartCandidates.find((c) => c.id === ticketB);
    expect(JSON.stringify(candA?.state ?? {})).toContain('alpha comment');
    expect(JSON.stringify(candB?.state ?? {})).not.toContain('bravo comment');

    const missingViaContext: SearchPrincipalInput = {
      user: wideHuman,
      viaPrincipalUserId: randomUUID(),
    };
    expect(
      await runWithTenant(tenant, () => loadTicketCandidates(db as Knex.Transaction, tenant, missingViaContext, [ticketA], new Map([[ticketA, []]]))),
    ).toEqual([]);
    expect(
      await runWithTenant(tenant, () => loadProjectCandidates(db as Knex.Transaction, tenant, missingViaContext, [projectA])),
    ).toEqual([]);
    const faultPrincipal = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, missingViaContext));
    expect(faultPrincipal.scopeFault).toBe(true);
    expect(faultPrincipal.clientAccess).toEqual({ mode: 'denied' });
  }, HOOK_TIMEOUT);

  it('batches live comment visibility checks into a single O(1) SQL query (never N+1 per comment)', async () => {
    const term = 'batchedcommentvisibilitytoken';
    const portalContactId = randomUUID();
    await insertRow('contacts', {
      contact_name_id: portalContactId,
      full_name: 'Batch Comment Contact',
      client_id: clientA,
      is_client_admin: true,
      contact_kind: 'person',
    });
    const portalUser = await seedUser('portal-batch-comments', [['ticket', 'read']], {
      userType: 'client',
      clientId: clientA,
      contactId: portalContactId,
    });

    const ticketId = randomUUID();
    await insertRow('tickets', {
      ticket_id: ticketId,
      ticket_number: 'BC-101',
      title: `${term} parent ticket`,
      client_id: clientA,
      board_id: boardA,
      contact_name_id: portalContactId,
    });
    await indexEntity('ticket', ticketId);

    const visibleCommentIds: string[] = [];
    const hiddenCommentIds: string[] = [];

    // 4 visible published requester comments
    for (let i = 0; i < 4; i += 1) {
      const cid = randomUUID();
      const tid = randomUUID();
      await insertRow('comment_threads', {
        thread_id: tid,
        ticket_id: ticketId,
        root_comment_id: cid,
        is_internal: false,
        collaboration_audience: 'requester',
      });
      await insertRow('comments', {
        comment_id: cid,
        ticket_id: ticketId,
        thread_id: tid,
        user_id: ctx.user.user_id,
        note: `${term} visible requester comment ${i}`,
        is_internal: false,
        is_resolution: false,
        is_system_generated: false,
        publish_state: 'published',
      });
      await indexEntity('ticket_comment', cid);
      visibleCommentIds.push(cid);
    }

    // 1 deleted requester comment (indexed as stale row)
    const deletedCid = randomUUID();
    const deletedTid = randomUUID();
    await insertRow('comment_threads', {
      thread_id: deletedTid,
      ticket_id: ticketId,
      root_comment_id: deletedCid,
      is_internal: false,
      collaboration_audience: 'requester',
    });
    await insertRow('comments', {
      comment_id: deletedCid,
      ticket_id: ticketId,
      thread_id: deletedTid,
      user_id: ctx.user.user_id,
      note: `${term} deleted comment`,
      is_internal: false,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'published',
      deleted_at: new Date(),
    });
    await upsertSearchDoc(db, {
      tenant,
      objectType: 'ticket_comment',
      objectId: deletedCid,
      parentType: 'ticket',
      parentId: ticketId,
      title: `${term} parent ticket`,
      body: `${term} deleted comment`,
      url: `/msp/tickets/${ticketId}#comment-${deletedCid}`,
      acl: { requiredPermission: 'ticket:read', clientScopeId: clientA, isInternalOnly: false },
      sourceUpdatedAt: new Date(),
    });
    hiddenCommentIds.push(deletedCid);

    // 1 unpublished scheduled comment (indexed as stale row)
    const draftCid = randomUUID();
    const draftTid = randomUUID();
    await insertRow('comment_threads', {
      thread_id: draftTid,
      ticket_id: ticketId,
      root_comment_id: draftCid,
      is_internal: false,
      collaboration_audience: 'requester',
    });
    await insertRow('comments', {
      comment_id: draftCid,
      ticket_id: ticketId,
      thread_id: draftTid,
      user_id: ctx.user.user_id,
      note: `${term} scheduled comment`,
      is_internal: false,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'scheduled',
    });
    await upsertSearchDoc(db, {
      tenant,
      objectType: 'ticket_comment',
      objectId: draftCid,
      parentType: 'ticket',
      parentId: ticketId,
      title: `${term} parent ticket`,
      body: `${term} draft comment`,
      url: `/msp/tickets/${ticketId}#comment-${draftCid}`,
      acl: { requiredPermission: 'ticket:read', clientScopeId: clientA, isInternalOnly: false },
      sourceUpdatedAt: new Date(),
    });
    hiddenCommentIds.push(draftCid);

    // 1 internal note & 1 public-flagged reply on a private thread
    const internalCid = randomUUID();
    const privateThreadId = randomUUID();
    const replyOnPrivateCid = randomUUID();
    await insertRow('comment_threads', {
      thread_id: privateThreadId,
      ticket_id: ticketId,
      root_comment_id: internalCid,
      is_internal: true,
      collaboration_audience: 'organization_private',
    });
    await insertRow('comments', {
      comment_id: internalCid,
      ticket_id: ticketId,
      thread_id: privateThreadId,
      user_id: ctx.user.user_id,
      note: `${term} internal private note`,
      is_internal: true,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'published',
    });
    await insertRow('comments', {
      comment_id: replyOnPrivateCid,
      ticket_id: ticketId,
      thread_id: privateThreadId,
      user_id: ctx.user.user_id,
      note: `${term} public-flagged reply on private thread`,
      is_internal: false,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'published',
    });
    for (const cid of [internalCid, replyOnPrivateCid]) {
      await upsertSearchDoc(db, {
        tenant,
        objectType: 'ticket_comment',
        objectId: cid,
        parentType: 'ticket',
        parentId: ticketId,
        title: `${term} parent ticket`,
        body: `${term} private comment`,
        url: `/msp/tickets/${ticketId}#comment-${cid}`,
        acl: { requiredPermission: 'ticket:read', clientScopeId: clientA, isInternalOnly: false },
        sourceUpdatedAt: new Date(),
      });
      hiddenCommentIds.push(cid);
    }

    const allCommentIds = [...visibleCommentIds, ...hiddenCommentIds];
    const portalAcl = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, portalUser));

    // Direct batched helper check: 8 comments evaluated in exactly 1 SQL query.
    const directQueries: string[] = [];
    const onDirectQuery = (q: { sql?: string }) => {
      if (q.sql) directQueries.push(q.sql);
    };
    db.on('query', onDirectQuery);
    let visibleMap: Map<string, { comment_id: string; ticket_id: string; is_internal: boolean | null }>;
    try {
      visibleMap = await visibleCommentsForReader(db, portalAcl, allCommentIds, { kind: 'requester', tenant });
    } finally {
      db.off('query', onDirectQuery);
    }
    expect(directQueries).toHaveLength(1);
    expect([...visibleMap.keys()].sort()).toEqual([...visibleCommentIds].sort());

    // End-to-end JS fallback path (portal user + ticket redaction rule) must also execute
    // a single batched comments query rather than 1 + N queries.
    await assignBundle('user', portalUser.user_id, [
      {
        resourceType: 'ticket',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['description'] },
      },
    ]);
    const fallbackAcl = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, portalUser));
    const fallbackCommentQueries: string[] = [];
    const onFallbackQuery = (q: { sql?: string }) => {
      // The search statement itself carries the source read policy as a subquery; count only separate lookups.
      if (q.sql && q.sql.includes('"comments" as "c"') && !q.sql.includes('matched AS NOT MATERIALIZED')) fallbackCommentQueries.push(q.sql);
    };
    db.on('query', onFallbackQuery);
    try {
      const authorized = await buildAuthorizedSearchIndex({
        knex: db,
        tenant,
        query: term,
        allowedTypes: ['ticket_comment'],
        acl: fallbackAcl,
      });
      await prepareSearchVisibility(db, fallbackAcl, portalUser, authorized.allowedTypes);
      const page = await runSearchPage({
        knex: db,
        tenant,
        query: term,
        allowedTypes: authorized.allowedTypes,
        limit: 20,
        includeSnippets: false,
        acl: fallbackAcl,
        searchIndex: authorized.searchIndex,
      });
      expect(page.hits.map((h) => h.id).sort()).toEqual([...visibleCommentIds].sort());
      expect(page.countsByType.ticket_comment).toBe(4);
    } finally {
      db.off('query', onFallbackQuery);
    }
    expect(fallbackCommentQueries).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('uses SQL-compiled authorization without jsonb_to_recordset when unredacted, bounds every fallback SELECT with LIMIT across batches, and runs typeahead in one statement', async () => {
    const term = 'sqlcompiledboundedtoken';
    const redactedSecret = 'boundedredactedbodysecret77';
    const tech = await seedUser('tech-sql-compiled', ALL_MSP_PERMISSIONS);
    const otherTech = await seedUser('tech-other-compiled', ALL_MSP_PERMISSIONS);

    // Seed 10 tickets assigned to tech + 2 assigned to otherTech
    const myTicketIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const tid = randomUUID();
      await insertRow('tickets', {
        ticket_id: tid,
        ticket_number: `SQL-${100 + i}`,
        title: `${term} ${redactedSecret} assigned ticket ${i}`,
        client_id: clientA,
        board_id: boardA,
        assigned_to: tech.user_id,
      });
      await indexEntity('ticket', tid);
      myTicketIds.push(tid);
    }
    for (let i = 0; i < 2; i += 1) {
      const tid = randomUUID();
      await insertRow('tickets', {
        ticket_id: tid,
        ticket_number: `SQL-OTH-${i}`,
        title: `${term} other ticket ${i}`,
        client_id: clientA,
        board_id: boardA,
        assigned_to: otherTech.user_id,
      });
      await indexEntity('ticket', tid);
    }

    // 1. Unredacted `assigned` rule -> purely SQL-compiled (no jsonb_to_recordset, no candidate pre-fetch).
    await assignBundle('user', tech.user_id, [
      { resourceType: 'ticket', templateKey: 'assigned' },
    ]);

    const compiledQueries: string[] = [];
    const onCompiled = (q: { sql?: string }) => {
      if (q.sql) compiledQueries.push(q.sql);
    };
    db.on('query', onCompiled);
    let page1: Awaited<ReturnType<typeof runAppSearch>>;
    let page2: Awaited<ReturnType<typeof runAppSearch>>;
    let typeaheadSqlCompiled: Awaited<ReturnType<typeof runAppTypeahead>>;
    try {
      page1 = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, tech, { query: term, types: ['ticket'], limit: 4 }),
      );
      expect(page1.results).toHaveLength(4);
      expect(page1.totalCount).toBe(10);
      expect(page1.groups.ticket).toBe(10);
      expect(page1.nextCursor).toBeDefined();

      page2 = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, tech, { query: term, types: ['ticket'], limit: 4, cursor: page1.nextCursor }),
      );
      expect(page2.results).toHaveLength(4);
      expect(page2.totalCount).toBe(10);
      expect(new Set([...page1.results.map((r) => r.id), ...page2.results.map((r) => r.id)]).size).toBe(8);

      compiledQueries.length = 0;
      typeaheadSqlCompiled = await runWithTenant(tenant, () =>
        runAppTypeahead(db, tenant, tech, { query: term, types: ['ticket'] }),
      );
    } finally {
      db.off('query', onCompiled);
    }

    expect(typeaheadSqlCompiled.results).toHaveLength(5);
    expect(typeaheadSqlCompiled.totalCount).toBe(10);
    // SQL-compiled path: zero jsonb_to_recordset queries and exactly ONE search/count statement for typeahead.
    expect(compiledQueries.some((sql) => sql.includes('jsonb_to_recordset'))).toBe(false);
    const typeaheadSearchStmts = compiledQueries.filter((sql) => sql.includes('matched AS NOT MATERIALIZED'));
    expect(typeaheadSearchStmts).toHaveLength(1);

    // 2. Add field redaction rule -> enters bounded JS/redaction fallback path.
    const redactedTech = await seedUser('tech-bounded-redacted', ALL_MSP_PERMISSIONS);
    const otherClientTid = randomUUID();
    await insertRow('tickets', {
      ticket_id: otherClientTid,
      ticket_number: 'RED-EXCL',
      title: `${term} excluded`,
      client_id: clientB,
      board_id: boardA,
    });
    await indexEntity('ticket', otherClientTid);
    await assignBundle('user', redactedTech.user_id, [
      {
        resourceType: 'ticket',
        templateKey: 'selected_clients',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['title'] },
      },
    ]);
    const redactedAcl = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, redactedTech));

    // Scan 12 matching clientA tickets (by visible client name 'Alpha Record Client') with
    // candidateBatchSize = 3 -> bounded keyset batches, EVERY candidate SELECT includes LIMIT,
    // and totalCount/groups stay exact (12).
    const fallbackQueries: string[] = [];
    const onFallback = (q: { sql?: string }) => {
      if (q.sql) fallbackQueries.push(q.sql);
    };
    db.on('query', onFallback);
    try {
      const authorized = await buildAuthorizedSearchIndex({
        knex: db,
        tenant,
        query: 'Alpha Record Client',
        allowedTypes: ['ticket'],
        acl: redactedAcl,
        mode: 'full',
        candidateBatchSize: 3,
      });
      await prepareSearchVisibility(db, redactedAcl, redactedTech, authorized.allowedTypes);
      const fullPage = await runSearchPage({
        knex: db,
        tenant,
        query: 'Alpha Record Client',
        allowedTypes: authorized.allowedTypes,
        limit: 50,
        includeSnippets: true,
        acl: redactedAcl,
        searchIndex: authorized.searchIndex,
      });
      expect(fullPage.hits).toHaveLength(12);
      expect(fullPage.countsByType.ticket).toBe(12);

      // Every candidate fetch query must be explicitly bounded with LIMIT.
      const candidateQueries = fallbackQueries.filter(
        (sql) => sql.includes('SELECT\n        s.object_type,') || sql.includes('s.object_type,\n        s.object_id,'),
      );
      expect(candidateQueries.length).toBeGreaterThanOrEqual(4);
      for (const sql of candidateQueries) {
        expect(sql).toMatch(/LIMIT\s+(\$\d+|\?)/i);
      }

      // Searching the redacted title secret returns 0 hits.
      const secretRes = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, redactedTech, { query: redactedSecret, types: ['ticket'], limit: 20 }),
      );
      expect(secretRes.results).toEqual([]);
      expect(secretRes.totalCount).toBe(0);

      // Typeahead on the fallback path executes jsonb_to_recordset in ONE single statement (not two).
      fallbackQueries.length = 0;
      const typeaheadFallback = await runWithTenant(tenant, () =>
        runAppTypeahead(db, tenant, redactedTech, { query: 'Alpha Record Client', types: ['ticket'] }),
      );
      expect(typeaheadFallback.results).toHaveLength(5);
      expect(typeaheadFallback.totalCount).toBe(12);
      const recordsetQueries = fallbackQueries.filter((sql) => sql.includes('jsonb_to_recordset'));
      expect(recordsetQueries).toHaveLength(1);
    } finally {
      db.off('query', onFallback);
    }
  }, HOOK_TIMEOUT);

  it('isolates per-document redactions across clients so Client B content redaction never over-redacts Client A documents', async () => {
    const clientABodyToken = 'clientabodyunredactedtoken42';
    const clientBBodySecret = 'clientbbodyredactedsecret99';
    const clientBTitleToken = 'clientbvisibletitletoken77';

    const user = await seedUser('tech-doc-per-client-redaction', ALL_MSP_PERMISSIONS);

    const docAId = randomUUID();
    const docBId = randomUUID();

    await insertRow('documents', {
      document_id: docAId,
      document_name: 'Client A Standard Operations Guide',
      content: `Unredacted guide containing ${clientABodyToken} procedure details`,
      user_id: user.user_id,
      created_by: user.user_id,
      is_client_visible: true,
    });
    await insertRow('document_associations', {
      association_id: randomUUID(),
      document_id: docAId,
      entity_id: clientA,
      entity_type: 'client',
    });

    await insertRow('documents', {
      document_id: docBId,
      document_name: `${clientBTitleToken} Confidential Runbook`,
      content: `Confidential credentials ${clientBBodySecret} do not expose`,
      user_id: user.user_id,
      created_by: user.user_id,
      is_client_visible: true,
    });
    await insertRow('document_associations', {
      association_id: randomUUID(),
      document_id: docBId,
      entity_id: clientB,
      entity_type: 'client',
    });

    await indexEntity('document', docAId);
    await indexEntity('document', docBId);

    // Grant document:read across both Client A and Client B via bundle.
    await assignBundle('user', user.user_id, [
      { resourceType: 'document', templateKey: 'selected_clients', config: { selectedClientIds: [clientA, clientB] } },
    ]);

    // Test both bare 'content' and prefixed 'documents.content' per-client redactions on Client B only.
    const resolverId = `test-doc-per-client-redaction-${randomUUID()}`;
    for (const clientBRedactions of [['content'], ['documents.content']] as const) {
      registerBuiltinRuleResolver({
        id: resolverId,
        baseline: 'open',
        appliesTo: (input) => input.subject.userId === user.user_id,
        resolveRules: () => [],
        closedFields: (input) =>
          input.resource.type === 'document' && input.record?.clientId === clientB
            ? [...clientBRedactions]
            : [],
      });

      try {
        // 1. Searching clientABodyToken finds Client A's document with body/snippet intact across full search, typeahead, and REST.
        const fullA = await runWithTenant(tenant, () =>
          runAppSearch(db, tenant, user, { query: clientABodyToken, types: ['document'], limit: 20 }),
        );
        expect(fullA.results.map((r) => r.id)).toEqual([docAId]);
        expect(fullA.totalCount).toBe(1);
        expect(fullA.results[0]?.snippet ?? '').toContain(clientABodyToken);

        const typeaheadA = await runWithTenant(tenant, () =>
          runAppTypeahead(db, tenant, user, { query: clientABodyToken, types: ['document'] }),
        );
        expect(typeaheadA.results.map((r) => r.id)).toEqual([docAId]);
        expect(typeaheadA.totalCount).toBe(1);

        const restA = await callRestSearch({ user }, { query: clientABodyToken, types: ['document'], limit: 20 });
        expect(restA.results.map((r) => r.id)).toEqual([docAId]);
        expect(restA.totalCount).toBe(1);
        expect(restA.results[0]?.snippet ?? '').toContain(clientABodyToken);

        // 2. Searching clientBBodySecret returns 0 results across full search, typeahead, and REST.
        const fullBSecret = await runWithTenant(tenant, () =>
          runAppSearch(db, tenant, user, { query: clientBBodySecret, types: ['document'], limit: 20 }),
        );
        expect(fullBSecret.results).toEqual([]);
        expect(fullBSecret.totalCount).toBe(0);

        const typeaheadBSecret = await runWithTenant(tenant, () =>
          runAppTypeahead(db, tenant, user, { query: clientBBodySecret, types: ['document'] }),
        );
        expect(typeaheadBSecret.results).toEqual([]);
        expect(typeaheadBSecret.totalCount).toBe(0);

        const restBSecret = await callRestSearch({ user }, { query: clientBBodySecret, types: ['document'], limit: 20 });
        expect(restBSecret.results).toEqual([]);
        expect(restBSecret.totalCount).toBe(0);

        // 3. Searching Client B's visible title finds Client B's document with body redacted (no secret in snippet).
        const fullBTitle = await runWithTenant(tenant, () =>
          runAppSearch(db, tenant, user, { query: clientBTitleToken, types: ['document'], limit: 20 }),
        );
        expect(fullBTitle.results.map((r) => r.id)).toEqual([docBId]);
        expect(fullBTitle.totalCount).toBe(1);
        expect(`${fullBTitle.results[0]?.title} ${fullBTitle.results[0]?.snippet ?? ''}`).not.toContain(clientBBodySecret);

        const typeaheadBTitle = await runWithTenant(tenant, () =>
          runAppTypeahead(db, tenant, user, { query: clientBTitleToken, types: ['document'] }),
        );
        expect(typeaheadBTitle.results.map((r) => r.id)).toEqual([docBId]);
        expect(typeaheadBTitle.totalCount).toBe(1);

        const restBTitle = await callRestSearch({ user }, { query: clientBTitleToken, types: ['document'], limit: 20 });
        expect(restBTitle.results.map((r) => r.id)).toEqual([docBId]);
        expect(restBTitle.totalCount).toBe(1);
        expect(`${restBTitle.results[0]?.title} ${restBTitle.results[0]?.snippet ?? ''}`).not.toContain(clientBBodySecret);
      } finally {
        unregisterBuiltinRuleResolver(resolverId);
      }
    }
  }, HOOK_TIMEOUT);

  it('admits closed-baseline ticket:read grants using assigned or selected_boards without a client template while denying unnamed and reference types', async () => {
    const term = 'closedticketnonclienttoken';
    const assignedTech = await seedUser('tech-closed-assigned', [...ALL_MSP_PERMISSIONS, ['kb', 'read'], ['user', 'read']]);
    const boardTech = await seedUser('tech-closed-board', [...ALL_MSP_PERMISSIONS, ['kb', 'read'], ['user', 'read']]);
    const otherTech = await seedUser('tech-closed-other', ALL_MSP_PERMISSIONS);

    const assignedBoardATicket = randomUUID();
    const assignedBoardBTicket = randomUUID();
    const unassignedBoardATicket = randomUUID();
    await insertRow('tickets', {
      ticket_id: assignedBoardATicket,
      ticket_number: 'CB-101',
      title: `${term} assigned boardA`,
      client_id: clientA,
      board_id: boardA,
      assigned_to: assignedTech.user_id,
    });
    await insertRow('tickets', {
      ticket_id: assignedBoardBTicket,
      ticket_number: 'CB-102',
      title: `${term} assigned boardB`,
      client_id: clientB,
      board_id: boardB,
      assigned_to: assignedTech.user_id,
    });
    await insertRow('tickets', {
      ticket_id: unassignedBoardATicket,
      ticket_number: 'CB-103',
      title: `${term} unassigned boardA`,
      client_id: clientA,
      board_id: boardA,
      assigned_to: otherTech.user_id,
    });

    const invoiceId = randomUUID();
    await insertRow('invoices', {
      invoice_id: invoiceId,
      invoice_number: `INV-${term.slice(0, 8)}`,
      invoice_date: '2026-01-10',
      due_date: '2026-02-10',
      total_amount: 100,
      subtotal: 100,
      tax: 0,
      status: 'draft',
      is_manual: true,
      is_prepayment: false,
      client_id: clientA,
      currency_code: 'USD',
      invoice_type: 'standard',
      draft_adjustment_revision: 0,
    });
    const extraBoardId = randomUUID();
    await insertRow('boards', {
      board_id: extraBoardId,
      board_name: `${term} Board`,
      client_portal_visible: true,
    });
    const statusId = randomUUID();
    const statusName = `${term}-Status`;
    await insertRow('statuses', {
      status_id: statusId,
      name: statusName,
      status_type: 'ticket',
      board_id: boardA,
      order_number: 998,
    });

    await indexEntity('ticket', assignedBoardATicket);
    await indexEntity('ticket', assignedBoardBTicket);
    await indexEntity('ticket', unassignedBoardATicket);
    await indexEntity('invoice', invoiceId);
    await indexEntity('board', extraBoardId);
    await indexEntity('status', statusId);

    // Closed-baseline bundle #1: ticket:read with `assigned` (no client template).
    await assignBundle(
      'user',
      assignedTech.user_id,
      [{ resourceType: 'ticket', templateKey: 'assigned' }],
      'closed',
    );
    // Closed-baseline bundle #2: ticket:read with `selected_boards` (no client template).
    await assignBundle(
      'user',
      boardTech.user_id,
      [{ resourceType: 'ticket', templateKey: 'selected_boards', config: { selectedBoardIds: [boardA] } }],
      'closed',
    );

    const searchTypes: SearchObjectType[] = ['ticket', 'invoice', 'board', 'status'];

    const assignedRes = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, assignedTech, { query: term, types: searchTypes, limit: 50 }),
    );
    expect(new Set(assignedRes.results.map((r) => r.id))).toEqual(
      new Set([assignedBoardATicket, assignedBoardBTicket]),
    );
    expect(assignedRes.groups.ticket).toBe(2);
    expect(assignedRes.groups.invoice).toBe(0);
    expect(assignedRes.groups.board).toBe(0);
    expect(assignedRes.groups.status).toBe(0);
    expect(assignedRes.totalCount).toBe(2);

    const assignedTypeahead = await runWithTenant(tenant, () =>
      runAppTypeahead(db, tenant, assignedTech, { query: term, types: searchTypes }),
    );
    expect(new Set(assignedTypeahead.results.map((r) => r.id))).toEqual(
      new Set([assignedBoardATicket, assignedBoardBTicket]),
    );
    expect(assignedTypeahead.totalCount).toBe(2);

    const boardRes = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, boardTech, { query: term, types: searchTypes, limit: 50 }),
    );
    expect(new Set(boardRes.results.map((r) => r.id))).toEqual(
      new Set([assignedBoardATicket, unassignedBoardATicket]),
    );
    expect(boardRes.groups.ticket).toBe(2);
    expect(boardRes.groups.invoice).toBe(0);
    expect(boardRes.groups.board).toBe(0);
    expect(boardRes.groups.status).toBe(0);
    expect(boardRes.totalCount).toBe(2);

    const boardTypeahead = await runWithTenant(tenant, () =>
      runAppTypeahead(db, tenant, boardTech, { query: term, types: searchTypes }),
    );
    expect(new Set(boardTypeahead.results.map((r) => r.id))).toEqual(
      new Set([assignedBoardATicket, unassignedBoardATicket]),
    );
    expect(boardTypeahead.totalCount).toBe(2);
  }, HOOK_TIMEOUT);

  it('admits closed-baseline grants for non-client-owned resources (kb_article and user) while denying unnamed resources', async () => {
    const term = 'closednonclientownedtoken';
    const reader = await seedUser('tech-closed-kb-user', [...ALL_MSP_PERMISSIONS, ['kb', 'read'], ['user', 'read']]);
    const searchableUser = await seedUser(`${term}person`, ALL_MSP_PERMISSIONS);

    const docId = randomUUID();
    const articleId = randomUUID();
    await insertRow('documents', {
      document_id: docId,
      document_name: `${term} KB Guide`,
      content: `${term} knowledge base procedure`,
      user_id: ctx.user.user_id,
      created_by: ctx.user.user_id,
      is_client_visible: true,
    });
    await insertRow('kb_articles', {
      article_id: articleId,
      document_id: docId,
      slug: `${term}-kb-${articleId.slice(0, 8)}`,
      audience: 'internal',
      status: 'published',
    });

    const invoiceId = randomUUID();
    await insertRow('invoices', {
      invoice_id: invoiceId,
      invoice_number: `INV-${term.slice(0, 8)}`,
      invoice_date: '2026-01-10',
      due_date: '2026-02-10',
      total_amount: 250,
      subtotal: 250,
      tax: 0,
      status: 'draft',
      is_manual: true,
      is_prepayment: false,
      client_id: clientA,
      currency_code: 'USD',
      invoice_type: 'standard',
      draft_adjustment_revision: 0,
    });
    const extraBoardId = randomUUID();
    await insertRow('boards', {
      board_id: extraBoardId,
      board_name: `${term} Board`,
      client_portal_visible: true,
    });

    await indexEntity('kb_article', articleId);
    await indexEntity('user', searchableUser.user_id);
    await indexEntity('invoice', invoiceId);
    await indexEntity('board', extraBoardId);

    // Use non-client template ('own') on kb_article & user under a closed baseline to exercise
    // the exact onlyFacet neutralization path (`templateKey: null` with `baseline: 'closed'`).
    await assignBundle(
      'user',
      reader.user_id,
      [
        { resourceType: 'kb_article', templateKey: 'own' },
        { resourceType: 'user', templateKey: 'own' },
      ],
      'closed',
    );

    const searchTypes: SearchObjectType[] = ['kb_article', 'user', 'invoice', 'board'];

    const res = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, reader, { query: term, types: searchTypes, limit: 50 }),
    );
    expect(new Set(res.results.map((r) => r.id))).toEqual(new Set([articleId, searchableUser.user_id]));
    expect(res.groups.kb_article).toBe(1);
    expect(res.groups.user).toBe(1);
    expect(res.groups.invoice).toBe(0);
    expect(res.groups.board).toBe(0);
    expect(res.totalCount).toBe(2);

    const typeahead = await runWithTenant(tenant, () =>
      runAppTypeahead(db, tenant, reader, { query: term, types: searchTypes }),
    );
    expect(new Set(typeahead.results.map((r) => r.id))).toEqual(new Set([articleId, searchableUser.user_id]));
    expect(typeahead.totalCount).toBe(2);
  }, HOOK_TIMEOUT);

  it('preserves granted non-client-restricted resources across act-as principal intersection under closed-baseline bundles', async () => {
    const term = 'closedactasnonclienttoken';
    const perms = [...ALL_MSP_PERMISSIONS, ['kb', 'read'], ['user', 'read']] as const;
    const effectiveHuman = await seedUser('human-closed-actas', perms);
    const openHuman = await seedUser('human-open-actas', perms);
    const closedService = await seedUser('svc-closed-actas', perms, { userType: 'service' });
    const otherTech = await seedUser('other-closed-actas', ALL_MSP_PERMISSIONS);
    const searchableUser = await seedUser(`${term}directory`, ALL_MSP_PERMISSIONS);

    const allowedTicketId = randomUUID();
    const wrongBoardTicketId = randomUUID();
    const unassignedTicketId = randomUUID();
    await insertRow('tickets', {
      ticket_id: allowedTicketId,
      ticket_number: 'CA-101',
      title: `${term} assigned boardA`,
      client_id: clientA,
      board_id: boardA,
      assigned_to: effectiveHuman.user_id,
    });
    await insertRow('tickets', {
      ticket_id: wrongBoardTicketId,
      ticket_number: 'CA-102',
      title: `${term} assigned boardB`,
      client_id: clientA,
      board_id: boardB,
      assigned_to: effectiveHuman.user_id,
    });
    await insertRow('tickets', {
      ticket_id: unassignedTicketId,
      ticket_number: 'CA-103',
      title: `${term} unassigned boardA`,
      client_id: clientA,
      board_id: boardA,
      assigned_to: otherTech.user_id,
    });

    const docId = randomUUID();
    const articleId = randomUUID();
    await insertRow('documents', {
      document_id: docId,
      document_name: `${term} ActAs KB`,
      content: `${term} shared knowledge article`,
      user_id: ctx.user.user_id,
      created_by: ctx.user.user_id,
      is_client_visible: true,
    });
    await insertRow('kb_articles', {
      article_id: articleId,
      document_id: docId,
      slug: `${term}-actas-kb-${articleId.slice(0, 8)}`,
      audience: 'internal',
      status: 'published',
    });

    const invoiceId = randomUUID();
    await insertRow('invoices', {
      invoice_id: invoiceId,
      invoice_number: `INV-${term.slice(0, 8)}`,
      invoice_date: '2026-01-10',
      due_date: '2026-02-10',
      total_amount: 300,
      subtotal: 300,
      tax: 0,
      status: 'draft',
      is_manual: true,
      is_prepayment: false,
      client_id: clientA,
      currency_code: 'USD',
      invoice_type: 'standard',
      draft_adjustment_revision: 0,
    });

    await indexEntity('ticket', allowedTicketId);
    await indexEntity('ticket', wrongBoardTicketId);
    await indexEntity('ticket', unassignedTicketId);
    await indexEntity('kb_article', articleId);
    await indexEntity('user', searchableUser.user_id);
    await indexEntity('invoice', invoiceId);

    // Effective human: closed bundle granting ticket:read (assigned), kb_article:read (own), user:read (own).
    await assignBundle(
      'user',
      effectiveHuman.user_id,
      [
        { resourceType: 'ticket', templateKey: 'assigned' },
        { resourceType: 'kb_article', templateKey: 'own' },
        { resourceType: 'user', templateKey: 'own' },
      ],
      'closed',
    );
    // Acting service principal: closed bundle granting ticket:read (selected_boards: [boardA]) and kb_article:read (own) — NOT user or invoice.
    await assignBundle(
      'user',
      closedService.user_id,
      [
        { resourceType: 'ticket', templateKey: 'selected_boards', config: { selectedBoardIds: [boardA] } },
        { resourceType: 'kb_article', templateKey: 'own' },
      ],
      'closed',
    );

    const searchTypes: SearchObjectType[] = ['ticket', 'kb_article', 'user', 'invoice'];

    // Closed effective human + closed acting service principal:
    // - ticket: assigned to effectiveHuman AND on boardA -> allowedTicketId only
    // - kb_article: granted by both -> articleId
    // - user: denied because acting service principal's closed bundle does not grant user
    // - invoice: denied by both closed bundles
    const closedBoth = await runWithTenant(tenant, () =>
      runAppSearch(
        db,
        tenant,
        { user: effectiveHuman, viaPrincipalUserId: closedService.user_id },
        { query: term, types: searchTypes, limit: 50 },
      ),
    );
    expect(new Set(closedBoth.results.map((r) => r.id))).toEqual(new Set([allowedTicketId, articleId]));
    expect(closedBoth.groups.ticket).toBe(1);
    expect(closedBoth.groups.kb_article).toBe(1);
    expect(closedBoth.groups.user).toBe(0);
    expect(closedBoth.groups.invoice).toBe(0);
    expect(closedBoth.totalCount).toBe(2);

    // Open effective human + closed acting service principal:
    // - ticket: boardA tickets (allowedTicketId + unassignedTicketId)
    // - kb_article: articleId
    // - user & invoice: denied by acting service principal's closed bundle
    const openPlusClosed = await runWithTenant(tenant, () =>
      runAppSearch(
        db,
        tenant,
        { user: openHuman, viaPrincipalUserId: closedService.user_id },
        { query: term, types: searchTypes, limit: 50 },
      ),
    );
    expect(new Set(openPlusClosed.results.map((r) => r.id))).toEqual(
      new Set([allowedTicketId, unassignedTicketId, articleId]),
    );
    expect(openPlusClosed.groups.ticket).toBe(2);
    expect(openPlusClosed.groups.kb_article).toBe(1);
    expect(openPlusClosed.groups.user).toBe(0);
    expect(openPlusClosed.groups.invoice).toBe(0);
    expect(openPlusClosed.totalCount).toBe(3);

    const openPlusClosedTypeahead = await runWithTenant(tenant, () =>
      runAppTypeahead(
        db,
        tenant,
        { user: openHuman, viaPrincipalUserId: closedService.user_id },
        { query: term, types: searchTypes },
      ),
    );
    expect(new Set(openPlusClosedTypeahead.results.map((r) => r.id))).toEqual(
      new Set([allowedTicketId, unassignedTicketId, articleId]),
    );
    expect(openPlusClosedTypeahead.totalCount).toBe(3);
  }, HOOK_TIMEOUT);

  // ---------------------------------------------------------------------------
  // Source read policies and record-level policies hold at the same time.
  // Each reader below exercises a different evaluation path.
  // ---------------------------------------------------------------------------

  async function answers(user: IUserWithRoles | SearchPrincipalInput, query: string, types: SearchObjectType[]) {
    return runWithTenant(tenant, async () => ({
      full: await runAppSearch(db, tenant, user as IUserWithRoles, { query, types, limit: 50 }),
      typeahead: await runAppTypeahead(db, tenant, user as IUserWithRoles, { query, types }),
    }));
  }

  function expectOnly(answer: Awaited<ReturnType<typeof answers>>, expected: string[]) {
    for (const page of [answer.full, answer.typeahead]) {
      expect(page.results.map((r) => r.id).sort()).toEqual([...expected].sort());
      expect(page.totalCount).toBe(expected.length);
      expect(Object.values(page.groups).reduce((sum, count) => sum + count, 0)).toBe(expected.length);
    }
  }

  async function insertTicket(id: string, clientId: string, title: string, number: string): Promise<void> {
    await insertRow('tickets', { ticket_id: id, ticket_number: number, title, client_id: clientId, board_id: boardA });
    await indexEntity('ticket', id);
  }

  async function insertComment(ticketId: string, text: string, conversationId: string | null = null): Promise<string> {
    const commentId = randomUUID();
    const threadId = randomUUID();
    await insertRow('comment_threads', {
      thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId, conversation_id: conversationId,
      is_internal: false, collaboration_audience: 'requester',
    });
    await insertRow('comments', {
      comment_id: commentId, ticket_id: ticketId, thread_id: threadId, user_id: ctx.user.user_id, note: text,
      is_internal: false, is_resolution: false, is_system_generated: false, publish_state: 'published',
    });
    if (!conversationId) {
      await indexEntity('ticket_comment', commentId);
      return commentId;
    }
    // A stale index row for a named-conversation comment must not be readable either.
    const ticket = await table('tickets').where({ ticket_id: ticketId }).first<{ client_id: string; title: string }>();
    await upsertSearchDoc(db, {
      tenant, objectType: 'ticket_comment', objectId: commentId, parentType: 'ticket', parentId: ticketId,
      title: ticket!.title, body: text, url: `/msp/tickets/${ticketId}`,
      acl: { requiredPermission: 'ticket:read', clientScopeId: ticket!.client_id }, sourceUpdatedAt: new Date(),
    });
    return commentId;
  }

  it('keeps named-conversation comments out on the source-policy, SQL-relation and redaction paths', async () => {
    const term = 'namedconversationtoken';
    const plain = await seedUser('plain-conv', ALL_MSP_PERMISSIONS);
    const scoped = await seedUser('scoped-conv', ALL_MSP_PERMISSIONS);
    const redacted = await seedUser('redacted-conv', ALL_MSP_PERMISSIONS);
    const ticketId = randomUUID();
    await insertTicket(ticketId, clientA, `${term} parent`, 'NC-1');
    const mainComment = await insertComment(ticketId, `${term} mainstream`);
    const conversationId = randomUUID();
    await insertRow('conversations', {
      conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId, name: 'Vendor thread',
      kind: 'internal', audience: 'organization_private', created_by: plain.user_id, creation_operation_id: randomUUID(),
    });
    await insertComment(ticketId, `${term} sidebar`, conversationId);
    await assignBundle('user', scoped.user_id, [
      { resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);
    await assignBundle('user', redacted.user_id, [
      { resourceType: 'ticket', templateKey: 'selected_clients', constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['description'] } },
    ]);

    for (const reader of [plain, scoped]) {
      expectOnly(await answers(reader, term, ['ticket', 'ticket_comment']), [ticketId, mainComment]);
      expectOnly(await answers(reader, 'sidebar', ['ticket_comment']), []);
      expectOnly(await answers(reader, 'mainstream', ['ticket_comment']), [mainComment]);
    }
    // The redacting reader matches comments by the ticket title only, never by a body.
    expectOnly(await answers(redacted, term, ['ticket', 'ticket_comment']), [ticketId, mainComment]);
    expectOnly(await answers(redacted, 'sidebar', ['ticket_comment']), []);
    expectOnly(await answers(redacted, 'mainstream', ['ticket_comment']), []);
  }, HOOK_TIMEOUT);

  it('admits tickets and comments under act-as only when both subjects may read them', async () => {
    const term = 'actaspairtoken';
    const effective = await seedUser('actas-effective', ALL_MSP_PERMISSIONS);
    const via = await seedUser('actas-via', ALL_MSP_PERMISSIONS);
    const clientC = await createClient(db, tenant, 'Charlie Record Client');
    const tickets = [randomUUID(), randomUUID(), randomUUID()];
    const comments: string[] = [];
    for (const [index, clientId] of [clientA, clientB, clientC].entries()) {
      await insertTicket(tickets[index]!, clientId, `${term} ticket ${index}`, `AA-${index}`);
      comments.push(await insertComment(tickets[index]!, `${term} reply ${index}`));
    }
    const restrict = (userId: string, clientIds: string[], redactedFields?: string[]) => assignBundle('user', userId, [{
      resourceType: 'ticket', templateKey: 'selected_clients',
      ...(redactedFields ? { constraintKey: 'hide_sensitive_fields' } : {}),
      config: { selectedClientIds: clientIds, ...(redactedFields ? { redactedFields } : {}) },
    }]);
    await restrict(effective.user_id, [clientA, clientB]);
    await restrict(via.user_id, [clientB, clientC]);
    const types: SearchObjectType[] = ['ticket', 'ticket_comment'];

    expectOnly(await answers(effective, term, types), [tickets[0]!, tickets[1]!, comments[0]!, comments[1]!]);
    expectOnly(await answers(via, term, types), [tickets[1]!, tickets[2]!, comments[1]!, comments[2]!]);
    expectOnly(await answers({ user: effective, viaPrincipalUserId: via.user_id }, term, types), [tickets[1]!, comments[1]!]);

    // Smart search's live comment check by itself, without the index ACL that also clips clients.
    const admitted = async (input: SearchPrincipalInput) => {
      const principal = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, input));
      const admission = await runWithTenant(tenant, () =>
        prepareTicketCommentAdmission(db, principal, principal.policySubjects![0]!.user, tickets));
      const rows = await table('app_search_index as s')
        .where('s.object_type', 'ticket_comment')
        .whereIn('s.object_id', comments)
        .whereRaw(admission.sql, admission.bindings)
        .select<Array<{ object_id: string }>>('s.object_id');
      return rows.map((row) => row.object_id).sort();
    };
    expect(await admitted(effective)).toEqual([comments[0]!, comments[1]!].sort());
    expect(await admitted(via)).toEqual([comments[1]!, comments[2]!].sort());
    expect(await admitted({ user: effective, viaPrincipalUserId: via.user_id })).toEqual([comments[1]!]);

    // The same pair on the redaction path: one subject hides a field, so bodies disappear for both.
    const redactingVia = await seedUser('actas-via-redacting', ALL_MSP_PERMISSIONS);
    await restrict(redactingVia.user_id, [clientB, clientC], ['description']);
    expectOnly(
      await answers({ user: effective, viaPrincipalUserId: redactingVia.user_id }, term, types),
      [tickets[1]!, comments[1]!],
    );
    expectOnly(await answers({ user: effective, viaPrincipalUserId: redactingVia.user_id }, 'reply', types), []);
  }, HOOK_TIMEOUT);

  async function portalReader(label: string, clientId: string, perms: ReadonlyArray<readonly [string, string]>) {
    const contactId = randomUUID();
    await insertRow('contacts', {
      contact_name_id: contactId, full_name: label, client_id: clientId, is_client_admin: true, contact_kind: 'person',
    });
    return seedUser(label, perms, { userType: 'client', clientId, contactId });
  }

  it('applies the knowledge-base client restriction to portal results, counts and typeahead', async () => {
    const term = 'kbrestrictiontoken';
    const reader = await portalReader('portal-kb', clientA, [['kb', 'read'], ['document', 'read']]);
    const article = async (label: string, restrictedTo: string | null, audience = 'client', status = 'published') => {
      const documentId = randomUUID();
      const articleId = randomUUID();
      await insertRow('documents', {
        document_id: documentId, document_name: `${term} ${label}`, user_id: ctx.user.user_id,
        created_by: ctx.user.user_id, is_client_visible: true,
      });
      await insertRow('kb_articles', {
        article_id: articleId, document_id: documentId, slug: `${label}-${articleId}`, audience,
        status, client_scope: restrictedTo ? 'restricted' : 'all',
      });
      if (restrictedTo) await insertRow('kb_article_clients', { article_id: articleId, client_id: restrictedTo });
      await indexEntity('kb_article', articleId);
      return articleId;
    };
    const open = await article('open', null);
    const own = await article('own', clientA);
    await article('foreign', clientB);
    await article('internal', null, 'internal');
    await article('unpublished', null, 'client', 'draft');

    expectOnly(await answers(reader, term, ['kb_article']), [open, own]);
  }, HOOK_TIMEOUT);

  it('requires a live article for portal knowledge-base results, counts and typeahead', async () => {
    const term = 'kborphantoken';
    const reader = await portalReader('portal-kb-orphan', clientA, [['kb', 'read'], ['document', 'read']]);
    const article = async (label: string, audience: string, restrictedTo: string | null) => {
      const documentId = randomUUID();
      const articleId = randomUUID();
      await insertRow('documents', {
        document_id: documentId, document_name: `${term} ${label}`, user_id: ctx.user.user_id,
        created_by: ctx.user.user_id, is_client_visible: true,
      });
      await insertRow('kb_articles', {
        article_id: articleId, document_id: documentId, slug: `${label}-${articleId}`, audience,
        status: 'published', client_scope: restrictedTo ? 'restricted' : 'all',
      });
      if (restrictedTo) await insertRow('kb_article_clients', { article_id: articleId, client_id: restrictedTo });
      await indexEntity('kb_article', articleId);
      return articleId;
    };
    const readable = await article('readable', 'client', null);
    const gone = [await article('internal', 'internal', null), await article('restricted', 'client', clientB)];
    await table('kb_article_clients').whereIn('article_id', gone).delete();
    await table('kb_articles').whereIn('article_id', gone).delete();
    expect(await table('app_search_index').where({ object_type: 'kb_article' }).whereIn('object_id', gone)).toHaveLength(2);

    expectOnly(await answers(reader, term, ['kb_article']), [readable]);
  }, HOOK_TIMEOUT);

  it('keeps a call document recorded against a merged client readable to the surviving client only', async () => {
    const term = 'mergedcalltoken';
    const survivor = await createClient(db, tenant, 'Surviving Record Client');
    const merged = await createClient(db, tenant, 'Merged Record Client');
    await table('clients').where({ client_id: merged }).update({ is_inactive: true, merged_into_client_id: survivor });
    const perms = [['ticket', 'read'], ['document', 'read']] as const;
    const reader = await portalReader('portal-merged-call', survivor, perms);
    const outsider = await portalReader('portal-other-call', clientB, perms);
    // The ticket-parent check resolves the reader from the stored user row.
    for (const user of [reader, outsider]) {
      await table('users').where({ user_id: user.user_id }).update({ contact_id: user.contact_id });
    }

    const ticketId = randomUUID();
    await insertTicket(ticketId, survivor, 'Call follow-up', 'MC-1');
    const callId = randomUUID();
    const documentId = randomUUID();
    await insertRow('telephony_call_records', {
      call_record_id: callId, provider: 'teams', provider_call_id: callId, direction: 'inbound', matched_client_id: merged,
    });
    await insertRow('documents', {
      document_id: documentId, document_name: `${term} transcript`, user_id: ctx.user.user_id,
      created_by: ctx.user.user_id, is_client_visible: true,
    });
    await insertRow('document_associations', {
      association_id: randomUUID(), document_id: documentId, entity_type: 'ticket', entity_id: ticketId,
    });
    await insertRow('telephony_call_artifacts', {
      artifact_id: randomUUID(), call_record_id: callId, artifact_type: 'transcript',
      provider_artifact_id: randomUUID(), document_id: documentId,
    });
    await indexEntity('document', documentId);

    expectOnly(await answers(reader, term, ['document']), [documentId]);
    expectOnly(await answers(outsider, term, ['document']), []);
  }, HOOK_TIMEOUT);

  it('keeps another user\'s task-description draft document out of results and counts', async () => {
    const term = 'taskdraftdocumenttoken';
    const owner = await seedUser('draft-owner', ALL_MSP_PERMISSIONS);
    const plain = await seedUser('draft-plain', ALL_MSP_PERMISSIONS);
    const scoped = await seedUser('draft-scoped', ALL_MSP_PERMISSIONS);
    const portal = await portalReader('portal-draft', clientA, [['document', 'read']]);
    const document = async (label: string) => {
      const documentId = randomUUID();
      await insertRow('documents', {
        document_id: documentId, document_name: `${term} ${label}`, user_id: owner.user_id,
        created_by: owner.user_id, is_client_visible: true,
      });
      await insertRow('document_associations', {
        association_id: randomUUID(), document_id: documentId, entity_type: 'client', entity_id: clientA,
      });
      await indexEntity('document', documentId);
      return documentId;
    };
    const saved = await document('saved');
    const draft = await document('draft');
    await insertRow('project_task_description_upload_sessions', {
      session_id: randomUUID(), created_by: owner.user_id, phase_id: randomUUID(), state: 'open',
      document_ids: JSON.stringify([draft]),
    });
    await assignBundle('user', scoped.user_id, [
      { resourceType: 'document', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    // The owner sees the draft; unrestricted staff (source SQL), restricted staff (record relation)
    // and portal readers (per-record check) see only the saved document.
    expectOnly(await answers(owner, term, ['document']), [saved, draft]);
    for (const reader of [plain, scoped, portal]) {
      expectOnly(await answers(reader, term, ['document']), [saved]);
    }
  }, HOOK_TIMEOUT);

  // ---------------------------------------------------------------------------
  // Portal contact visibility for projects and assets
  // ---------------------------------------------------------------------------

  const PORTAL_TYPES: SearchObjectType[] = ['project', 'project_phase', 'project_task', 'asset'];
  const SHOW_ALL = { show_phases: true, show_tasks: true };

  /** Full search returns exactly `expected`; typeahead shows five of them and counts them all. */
  async function expectExactly(reader: IUserWithRoles | SearchPrincipalInput, query: string, types: SearchObjectType[], expected: string[]) {
    const { full, typeahead } = await answers(reader, query, types);
    expect(full.results.map((r) => r.id).sort()).toEqual([...expected].sort());
    expect(full.totalCount).toBe(expected.length);
    expect(typeahead.totalCount).toBe(expected.length);
    expect(typeahead.groups).toEqual(full.groups);
    expect(typeahead.results).toHaveLength(Math.min(5, expected.length));
    for (const result of typeahead.results) expect(expected).toContain(result.id);
    return full;
  }

  async function seedPortalProject(options: {
    name: string;
    contactId: string | null;
    config?: Record<string, unknown> | null;
    inactive?: boolean;
    description?: string;
    /** `null` leaves the task without a status mapping. */
    mappingVisible?: boolean | null;
  }) {
    const projectId = randomUUID();
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await insertRow('projects', {
      project_id: projectId, project_number: `PV-${projectId.slice(0, 8)}`, project_name: `${options.name} project`,
      status: projectStatusId, wbs_code: `W-${projectId.slice(0, 8)}`, client_id: clientA,
      contact_name_id: options.contactId, is_inactive: options.inactive ?? false,
      client_portal_config: options.config === null ? null : JSON.stringify(options.config ?? SHOW_ALL),
    });
    await insertRow('project_phases', {
      phase_id: phaseId, project_id: projectId, phase_name: `${options.name} phase`, status: 'active',
      order_number: 1, wbs_code: '1.1',
    });
    let mappingId: string | null = null;
    if (options.mappingVisible !== null) {
      mappingId = randomUUID();
      await insertRow('project_status_mappings', {
        project_status_mapping_id: mappingId, project_id: projectId, status_id: projectStatusId,
        display_order: 1, is_visible: options.mappingVisible ?? true,
      });
    }
    await insertRow('project_tasks', {
      task_id: taskId, phase_id: phaseId, task_name: `${options.name} task`, wbs_code: '1.1.1',
      task_type_key: 'task', project_status_mapping_id: mappingId, description: options.description ?? null,
    });
    await indexEntity('project', projectId);
    await indexEntity('project_phase', phaseId);
    await indexEntity('project_task', taskId);
    return { projectId, phaseId, taskId };
  }

  async function seedPortalAsset(name: string, contactId: string | null) {
    const assetId = randomUUID();
    await insertRow('assets', {
      asset_id: assetId, asset_tag: `PA-${assetId.slice(0, 8)}`, name: `${name} asset`, status: 'active',
      asset_type: 'workstation', client_id: clientA, ownership: 'client', contact_name_id: contactId,
    });
    await indexEntity('asset', assetId);
    return assetId;
  }

  async function seedContactScopedPortal(label: string) {
    const contactId = randomUUID();
    const otherContactId = randomUUID();
    const groupId = randomUUID();
    for (const [id, name] of [[contactId, `${label} me`], [otherContactId, `${label} colleague`]] as const) {
      await insertRow('contacts', {
        contact_name_id: id, full_name: name, client_id: clientA, is_client_admin: false, contact_kind: 'person',
      });
    }
    await insertRow('client_portal_visibility_groups', {
      group_id: groupId, client_id: clientA, name: `${label} contact scope`,
      ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'contact',
    });
    await insertRow('client_portal_visibility_group_contacts', { group_id: groupId, contact_name_id: contactId });
    const user = await seedUser(label, [['project', 'read'], ['asset', 'read']], {
      userType: 'client', clientId: clientA, contactId,
    });
    return { user, contactId, otherContactId };
  }

  async function verifiedIds(user: IUserWithRoles, records: Array<{ type: SearchObjectType; id: string }>) {
    return runWithTenant(tenant, async () => {
      const principal = await resolveSearchPrincipal(db, tenant, user);
      return (await verifyResultVisibility(db, principal, records)).map((record) => record.id);
    });
  }

  it('limits portal project, phase, task and asset search to what the portal shows the contact', async () => {
    const term = 'portalrecordscopetoken';
    const { user, contactId, otherContactId } = await seedContactScopedPortal('portal-records');

    const mine = await seedPortalProject({ name: `${term} mine`, contactId });
    const theirs = await seedPortalProject({ name: `${term} theirs`, contactId: otherContactId });
    const inactive = await seedPortalProject({ name: `${term} inactive`, contactId, inactive: true });
    const noPhases = await seedPortalProject({ name: `${term} nophases`, contactId, config: { show_tasks: true } });
    const noTasks = await seedPortalProject({ name: `${term} notasks`, contactId, config: { show_phases: true } });
    const hiddenStatus = await seedPortalProject({ name: `${term} hiddenstatus`, contactId, mappingVisible: false });
    const unmapped = await seedPortalProject({ name: `${term} unmapped`, contactId, mappingVisible: null });
    const nameless = await seedPortalProject({
      name: `${term} nameless`, contactId, config: { ...SHOW_ALL, visible_task_fields: ['due_date'] },
    });
    // A null config is the portal default: neither phases nor tasks.
    const unconfigured = await seedPortalProject({ name: `${term} unconfigured`, contactId, config: null });

    const myAsset = await seedPortalAsset(`${term} mine`, contactId);
    const theirAsset = await seedPortalAsset(`${term} theirs`, otherContactId);
    const unassignedAsset = await seedPortalAsset(`${term} unassigned`, null);
    const sharedAsset = await seedPortalAsset(`${term} shared`, null);
    const groupId = randomUUID();
    await insertRow('asset_groups', { group_id: groupId, client_id: clientA, name: 'Hot desk', kind: 'shared_workspace' });
    await insertRow('asset_group_members', { group_id: groupId, asset_id: sharedAsset });
    await insertRow('asset_group_contacts', { group_id: groupId, contact_name_id: contactId, role: 'user' });

    const visibleProjects = [mine, noPhases, noTasks, hiddenStatus, unmapped, nameless, unconfigured].map((p) => p.projectId);
    const visiblePhases = [mine, noTasks, hiddenStatus, unmapped, nameless].map((p) => p.phaseId);
    const visibleTasks = [mine, noPhases].map((p) => p.taskId);
    const visible = [...visibleProjects, ...visiblePhases, ...visibleTasks, myAsset, sharedAsset];

    const full = await expectExactly(user, term, PORTAL_TYPES, visible);
    expect(full.groups.project).toBe(visibleProjects.length);
    expect(full.groups.project_phase).toBe(visiblePhases.length);
    expect(full.groups.project_task).toBe(visibleTasks.length);
    expect(full.groups.asset).toBe(2);
    await expectExactly(user, 'theirs', PORTAL_TYPES, []);
    await expectExactly(user, 'inactive', PORTAL_TYPES, []);

    // The per-row verifiers, asked directly.
    const records = [mine, theirs, inactive, noPhases, noTasks, hiddenStatus, unmapped, nameless, unconfigured].flatMap((p) => [
      { type: 'project' as const, id: p.projectId },
      { type: 'project_phase' as const, id: p.phaseId },
      { type: 'project_task' as const, id: p.taskId },
    ]).concat([myAsset, theirAsset, unassignedAsset, sharedAsset].map((id) => ({ type: 'asset' as const, id })) as never);
    expect((await verifiedIds(user, records)).sort()).toEqual([...visible].sort());

    // A portal user acting through a staff key, and staff acting for the portal user, get the portal view.
    const staff = await seedUser('portal-records-staff', ALL_MSP_PERMISSIONS);
    await expectExactly({ user: staff, viaPrincipalUserId: user.user_id, viaPrincipalUser: user }, term, PORTAL_TYPES, visible);
    await expectExactly({ user, viaPrincipalUserId: staff.user_id }, term, PORTAL_TYPES, visible);

    // Redaction rules send these families through the per-record path; the same portal rules hold there.
    await assignBundle('user', user.user_id, [
      { resourceType: 'project', templateKey: 'selected_clients', constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['assigned_to'] } },
      { resourceType: 'asset', templateKey: 'selected_clients', constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['serial_number'] } },
    ]);
    await expectExactly(user, term, PORTAL_TYPES, visible);

    // No resolvable visibility context means nothing, never the client-only answer.
    const lost = { ...user, contact_id: randomUUID() } as IUserWithRoles;
    await expectExactly(lost, term, PORTAL_TYPES, []);
    expect(await verifiedIds(lost, records)).toEqual([]);
  }, HOOK_TIMEOUT);

  it('keeps a hidden portal task description out of matches, ranking and snippets', async () => {
    const hiddenTerm = 'qvxjzkwhorl';
    const shownTerm = 'plmoknbvcrx';
    const name = 'maskedfieldcase';
    const { user, contactId } = await seedContactScopedPortal('portal-description');
    const hidden = await seedPortalProject({ name: `${name} hidden`, contactId, description: `${hiddenTerm} internal` });
    const shown = await seedPortalProject({
      name: `${name} shown`, contactId, description: `${shownTerm} published`,
      config: { ...SHOW_ALL, visible_task_fields: ['task_name', 'description'] },
    });

    const check = async () => {
      await expectExactly(user, hiddenTerm, ['project_task'], []);
      const found = await expectExactly(user, shownTerm, ['project_task'], [shown.taskId]);
      expect(found.results[0]!.snippet).toContain(shownTerm);
      const byName = await expectExactly(user, name, ['project_task'], [hidden.taskId, shown.taskId]);
      expect(JSON.stringify(byName)).not.toContain(hiddenTerm);
    };
    await check();
    const staff = await seedUser('description-staff', ALL_MSP_PERMISSIONS);
    await expectExactly(staff, hiddenTerm, ['project_task'], [hidden.taskId]);

    // The same on the per-record path.
    await assignBundle('user', user.user_id, [
      { resourceType: 'project', templateKey: 'selected_clients', constraintKey: 'hide_sensitive_fields',
        config: { selectedClientIds: [clientA], redactedFields: ['assigned_to'] } },
    ]);
    await check();
  }, HOOK_TIMEOUT);

  // ---------------------------------------------------------------------------
  // Schedule entry rules SQL cannot express
  // ---------------------------------------------------------------------------

  async function seedScheduleEntry(title: string, clientId: string, number: string) {
    const ticketId = randomUUID();
    await insertRow('tickets', { ticket_id: ticketId, ticket_number: number, title: 'work', client_id: clientId, board_id: boardA });
    const entryId = randomUUID();
    await insertRow('schedule_entries', {
      entry_id: entryId, title, status: 'scheduled', work_item_id: ticketId, work_item_type: 'ticket',
      scheduled_start: new Date(), scheduled_end: new Date(Date.now() + 3_600_000),
    });
    await indexEntity('schedule_entry', entryId);
    return { entryId, ticketId };
  }

  async function scheduleRule(userId: string, templateKey: string, config: Record<string, unknown>, constraintKey?: string) {
    await assignBundle('user', userId, [{ resourceType: 'schedule_entry', templateKey, config }]);
    if (constraintKey) await table('authorization_bundle_rules').where({ resource_type: 'schedule_entry' }).update({ constraint_key: constraintKey });
  }

  async function searchSql<T>(run: () => Promise<T>): Promise<{ result: T; fallbackRan: boolean }> {
    const queries: string[] = [];
    const listener = (query: { sql?: string }) => { if (query.sql) queries.push(query.sql); };
    db.on('query', listener);
    try {
      const result = await run();
      return { result, fallbackRan: queries.some((sql) => sql.includes('jsonb_to_recordset')) };
    } finally {
      db.removeListener('query', listener);
    }
  }

  /** The ids the authorized relation holds, before the ACL's client filter or any verifier. */
  async function relationIds(user: IUserWithRoles, query: string) {
    return runWithTenant(tenant, async () => {
      const principal = await resolveSearchPrincipal(db, tenant, user);
      const relation = await buildAuthorizedSearchIndex({
        knex: db, tenant, query, allowedTypes: ['schedule_entry'], acl: principal,
      });
      // The builder returns no relation at all when nothing is admitted.
      if (!relation.searchIndex) return [];
      const rows = await db.raw(`SELECT s.object_id FROM ${relation.searchIndex.sql} WHERE s.object_type = 'schedule_entry'`,
        relation.searchIndex.bindings as never);
      return (rows.rows as Array<{ object_id: string }>).map((row) => row.object_id).sort();
    });
  }

  it('sends a schedule entry rule SQL cannot express to the per-record path, and keeps a supported rule in SQL', async () => {
    const term = 'schedulefallbacktoken';
    const perms = [...ALL_MSP_PERMISSIONS, ['user_schedule', 'read']] as const;
    const reader = await seedUser('schedule-unsupported', perms);
    const own = await seedScheduleEntry(`${term} own`, clientA, 'SC-1');
    await seedScheduleEntry(`${term} other`, clientB, 'SC-2');
    // The index still says client A, but the work item has since moved to client B.
    const moved = await seedScheduleEntry(`${term} moved`, clientA, 'SC-3');
    await table('tickets').where({ ticket_id: moved.ticketId }).update({ client_id: clientB });
    await scheduleRule(reader.user_id, 'selected_clients', { selectedClientIds: [clientA] }, 'future_schedule_visibility');

    const captureMessage = vi.fn();
    const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
    try {
      const unsupported = await searchSql(() => answers(reader, term, ['schedule_entry']));
      expect(unsupported.fallbackRan).toBe(true);
      expectOnly(unsupported.result, [own.entryId]);
      expect(unsupported.result.full.groups.schedule_entry).toBe(1);
      expect(await relationIds(reader, term)).toEqual([own.entryId]);
      expect(captureMessage).not.toHaveBeenCalledWith('search.acl_drift', expect.anything());

      await table('authorization_bundle_rules').where({ resource_type: 'schedule_entry' }).update({ constraint_key: null });
      const supported = await searchSql(() => answers(reader, term, ['schedule_entry']));
      expect(supported.fallbackRan).toBe(false);
      expectOnly(supported.result, [own.entryId]);
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
    }
  }, HOOK_TIMEOUT);

  it('never drops an unsupported schedule entry rule that follows one SQL can express', async () => {
    const term = 'scheduledroppedruletoken';
    const reader = await seedUser('schedule-dropped', [['user_schedule', 'read']]);
    const one = await seedScheduleEntry(`${term} one`, clientA, 'SD-1');
    await seedScheduleEntry(`${term} two`, clientB, 'SD-2');
    // The client rule compiles to SQL and admits client A's entry; the unsupported rule narrows that to assigned
    // work. A SQL plan built from the first rule alone would hand client A's entry to a reader assigned to nothing.
    const control = await seedUser('schedule-client-only', [['user_schedule', 'read']]);
    await scheduleRule(control.user_id, 'selected_clients', { selectedClientIds: [clientA] });
    expectOnly(await answers(control, term, ['schedule_entry']), [one.entryId]);

    await assignBundle('user', reader.user_id, [
      { resourceType: 'schedule_entry', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
      { resourceType: 'schedule_entry', templateKey: 'assigned', config: {} },
    ]);
    // Rewriting the row also keeps it after the client rule, the order in which SQL compilation used to drop it.
    await table('authorization_bundle_rules')
      .where({ template_key: 'assigned' })
      .update({ constraint_key: 'future_schedule_visibility' });

    const captureMessage = vi.fn();
    const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
    try {
      // The relation is what gets ranked and counted: a verifier removing the row afterwards is too late.
      expect(await relationIds(reader, term)).toEqual([]);
      expectOnly(await answers(reader, term, ['schedule_entry']), []);
      expect(captureMessage).not.toHaveBeenCalledWith('search.acl_drift', expect.anything());
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
    }
  }, HOOK_TIMEOUT);

  // ---------------------------------------------------------------------------
  // Staff document search matches the canonical document decision
  // ---------------------------------------------------------------------------

  const DOC_TERM = 'staffparitytoken';
  const HOUR = 3_600_000;

  async function seedStaffDocument(label: string, links: Array<[string, string]> = []) {
    const documentId = randomUUID();
    await insertRow('documents', {
      document_id: documentId, document_name: `${DOC_TERM} ${label}`, user_id: ctx.user.user_id, created_by: ctx.user.user_id,
    });
    for (const [entityType, entityId] of [['client', clientA], ...links] as Array<[string, string]>) {
      await insertRow('document_associations', {
        association_id: randomUUID(), document_id: documentId, entity_type: entityType, entity_id: entityId,
      });
    }
    await indexEntity('document', documentId);
    return documentId;
  }

  async function seedMixedDocuments(authorId: string) {
    const docs: Record<string, string> = {};
    const doc = async (label: string, links: Array<[string, string]> = []) => {
      docs[label] = await seedStaffDocument(label, links);
      return docs[label]!;
    };
    const ticketId = randomUUID();
    await insertRow('tickets', { ticket_id: ticketId, ticket_number: 'SP-1', title: 'parent', client_id: clientA, board_id: boardA });
    const task = await seedPortalProject({ name: 'parity parent', contactId: null });
    const assetId = await seedPortalAsset('parity parent', null);

    await doc('plain');
    await doc('ticket-parent', [['ticket', ticketId]]);
    await doc('ticket-gone', [['ticket', randomUUID()]]);
    await doc('task-parent', [['project_task', task.taskId]]);
    await doc('task-gone', [['project_task', randomUUID()]]);
    await doc('either-parent', [['ticket', randomUUID()], ['project_task', task.taskId]]);
    await doc('both-parents', [['ticket', ticketId], ['project_task', task.taskId]]);
    await doc('asset', [['asset', assetId]]);
    await doc('asset-gone', [['asset', randomUUID()]]);
    await doc('asset-and-gone', [['asset', assetId], ['asset', randomUUID()]]);
    await doc('ticket-and-asset-gone', [['ticket', ticketId], ['asset', randomUUID()]]);
    const templateId = randomUUID();
    const templatePhaseId = randomUUID();
    const templateTaskId = randomUUID();
    await insertRow('project_templates', { template_id: templateId, template_name: `Parity ${templateId}`, created_by: authorId });
    await insertRow('project_template_phases', { template_phase_id: templatePhaseId, template_id: templateId, phase_name: 'p', order_key: 'a0' });
    await insertRow('project_template_tasks', { template_task_id: templateTaskId, template_phase_id: templatePhaseId, task_name: 't', order_key: 'a0' });
    for (const label of ['template-image', 'template-image-dead-ticket']) {
      const documentId = await doc(label, label === 'template-image' ? [] : [['ticket', randomUUID()]]);
      await insertRow('project_template_task_images', { template_task_id: templateTaskId, document_id: documentId });
    }

    const ticketComment = async (values: Record<string, unknown> = {}, conversationId: string | null = null) => {
      const commentId = randomUUID();
      const threadId = randomUUID();
      await insertRow('comment_threads', {
        thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId, conversation_id: conversationId,
        is_internal: false, collaboration_audience: 'requester',
      });
      await insertRow('comments', {
        comment_id: commentId, ticket_id: ticketId, thread_id: threadId, user_id: ctx.user.user_id, note: 'x',
        is_internal: false, is_resolution: false, is_system_generated: false, publish_state: 'published', ...values,
      });
      return commentId;
    };
    const attachment = async (label: string, values: Record<string, unknown>) => {
      await insertRow('ticket_comment_attachments', {
        ticket_id: ticketId, document_id: await doc(label), created_by: authorId,
        expires_at: new Date(Date.now() + HOUR), ...values,
      });
    };
    await attachment('attached', { state: 'attached', comment_id: await ticketComment() });
    await attachment('attached-internal', { state: 'attached', comment_id: await ticketComment({ is_internal: true }) });
    await attachment('attached-deleted', { state: 'attached', comment_id: await ticketComment({ deleted_at: new Date() }) });
    await attachment('attached-canceled', { state: 'attached', comment_id: await ticketComment({ publish_state: 'canceled' }) });
    await attachment('attached-no-comment', { state: 'attached', comment_id: randomUUID() });
    const conversationId = randomUUID();
    await insertRow('conversations', {
      conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId, name: 'Vendor thread',
      kind: 'internal', audience: 'organization_private', created_by: authorId, creation_operation_id: randomUUID(),
    });
    await attachment('attached-sidebar', { state: 'attached', comment_id: await ticketComment({}, conversationId) });
    await attachment('draft-own', { state: 'draft' });
    await attachment('draft-other', { state: 'draft', created_by: ctx.user.user_id });
    await attachment('draft-expired', { state: 'draft', expires_at: new Date(Date.now() - HOUR) });
    await attachment('removed', { state: 'removed' });
    await attachment('ticket-gone-attachment', { state: 'draft', ticket_id: randomUUID() });

    const taskComment = async (values: Record<string, unknown> = {}) => {
      const commentId = randomUUID();
      const threadId = randomUUID();
      await insertRow('comment_threads', { thread_id: threadId, project_task_id: task.taskId, root_comment_id: commentId, is_internal: true });
      await insertRow('project_task_comments', {
        task_comment_id: commentId, task_id: task.taskId, thread_id: threadId, user_id: ctx.user.user_id,
        author_type: 'internal', note: 'x', markdown_content: 'x', ...values,
      });
      return commentId;
    };
    const taskAttachment = async (label: string, values: Record<string, unknown>) => {
      await insertRow('comment_attachment_drafts', {
        entity_type: 'project_task', entity_id: task.taskId, document_id: await doc(label), created_by: authorId,
        expires_at: new Date(Date.now() + HOUR), ...values,
      });
    };
    await taskAttachment('task-attached', { state: 'attached', comment_id: await taskComment() });
    await taskAttachment('task-attached-deleted', { state: 'attached', comment_id: await taskComment({ deleted_at: new Date() }) });
    await taskAttachment('task-attached-no-comment', { state: 'attached', comment_id: randomUUID() });
    await taskAttachment('task-draft-own', { state: 'draft' });
    await taskAttachment('task-draft-other', { state: 'draft', created_by: ctx.user.user_id });
    await taskAttachment('task-draft-expired', { state: 'draft', expires_at: new Date(Date.now() - HOUR) });
    await taskAttachment('task-removed', { state: 'removed' });

    const callDocument = async (label: string, callClientId: string | null, links: Array<[string, string]>) => {
      const callId = randomUUID();
      await insertRow('telephony_call_records', {
        call_record_id: callId, provider: 'teams', provider_call_id: callId, direction: 'inbound', matched_client_id: callClientId,
      });
      await insertRow('telephony_call_artifacts', {
        artifact_id: randomUUID(), call_record_id: callId, artifact_type: 'transcript',
        provider_artifact_id: randomUUID(), document_id: await doc(label, links),
      });
    };
    await callDocument('call-same-client', clientA, [['ticket', ticketId]]);
    await callDocument('call-other-client', clientB, [['ticket', ticketId]]);
    await callDocument('call-unknown-client', null, [['ticket', ticketId]]);
    await callDocument('call-no-ticket', clientB, []);
    return docs;
  }

  async function canonicalDocumentIds(userIds: string[], documentIds: string[]) {
    return runWithTenant(tenant, async () => {
      let allowed = documentIds;
      for (const userId of userIds) {
        const user = await table('users').where({ user_id: userId }).first();
        const documents = await table('documents').whereIn('document_id', allowed);
        allowed = (await db.transaction((trx) => authorizeAndRedactDocuments(trx, tenant, { ...user, tenant }, documents)))
          .map((document) => document.document_id);
      }
      return allowed;
    });
  }

  async function withoutDrift<T>(run: () => Promise<T>): Promise<T> {
    const captureMessage = vi.fn();
    const previousSentry = (globalThis as { Sentry?: unknown }).Sentry;
    (globalThis as { Sentry?: unknown }).Sentry = { captureMessage };
    try {
      const result = await run();
      expect(captureMessage).not.toHaveBeenCalledWith('search.acl_drift', expect.anything());
      return result;
    } finally {
      (globalThis as { Sentry?: unknown }).Sentry = previousSentry;
    }
  }

  it('gives unrestricted staff exactly the documents the canonical document decision allows', async () => {
    const reader = await seedUser('parity-full', ALL_MSP_PERMISSIONS);
    const docs = await seedMixedDocuments(reader.user_id);
    const all = Object.values(docs);
    const labelOf = new Map(Object.entries(docs).map(([label, id]) => [id, label]));
    const labels = (ids: string[]) => ids.map((id) => labelOf.get(id)!).sort();

    const without = (resource: string) => ALL_MSP_PERMISSIONS.filter(([name]) => name !== resource);
    const readers = [
      reader,
      await seedUser('parity-task-comments', [...ALL_MSP_PERMISSIONS, ['project_task', 'read']]),
      await seedUser('parity-no-ticket', without('ticket')),
      await seedUser('parity-no-project', without('project')),
      await seedUser('parity-no-asset', without('asset')),
      await seedUser('parity-documents-only', [['document', 'read']]),
    ];

    await withoutDrift(async () => {
      for (const user of readers) {
        const expected = await canonicalDocumentIds([user.user_id], all);
        const full = await expectExactly(user, DOC_TERM, ['document'], expected);
        expect(labels(full.results.map((r) => r.id)), user.first_name).toEqual(labels(expected));
      }
      // Act-as needs both subjects to admit a document, each by their own permissions.
      const [, , noTicket, noProject] = readers;
      await expectExactly(
        { user: noTicket!, viaPrincipalUserId: noProject!.user_id }, DOC_TERM, ['document'],
        await canonicalDocumentIds([noTicket!.user_id, noProject!.user_id], all),
      );
    });

    // Guard the fixture itself: the comparison means something only if both outcomes occur.
    const allowed = labels(await canonicalDocumentIds([reader.user_id], all));
    expect(allowed).toEqual(expect.arrayContaining([
      'plain', 'ticket-parent', 'task-parent', 'either-parent', 'asset', 'template-image', 'attached', 'draft-own',
      'task-draft-own', 'call-same-client', 'call-no-ticket',
    ]));
    for (const denied of [
      'ticket-gone', 'task-gone', 'asset-gone', 'attached-deleted', 'attached-sidebar', 'draft-other', 'removed',
      'task-attached', 'task-draft-other', 'call-other-client',
    ]) expect(allowed).not.toContain(denied);
  }, HOOK_TIMEOUT);

  it('denies documents on tickets and tasks a technician with only ticket or project rules cannot read', async () => {
    const ticketOnA = randomUUID();
    const ticketOnB = randomUUID();
    await insertRow('tickets', { ticket_id: ticketOnA, ticket_number: 'TR-1', title: 'a', client_id: clientA, board_id: boardA });
    await insertRow('tickets', { ticket_id: ticketOnB, ticket_number: 'TR-2', title: 'b', client_id: clientA, board_id: boardB });
    const ticketUser = await seedUser('only-ticket-rule', ALL_MSP_PERMISSIONS);
    const projectUser = await seedUser('only-project-rule', ALL_MSP_PERMISSIONS);
    const hiddenProject = await seedPortalProject({ name: 'rule hidden', contactId: null });
    const shownProject = await seedPortalProject({ name: 'rule shown', contactId: null });
    await table('projects').where({ project_id: hiddenProject.projectId }).update({ client_id: clientB });

    const plain = await seedStaffDocument('plain');
    const onShownTicket = await seedStaffDocument('shown-ticket', [['ticket', ticketOnA]]);
    const onHiddenTicket = await seedStaffDocument('hidden-ticket', [['ticket', ticketOnB]]);
    const onShownTask = await seedStaffDocument('shown-task', [['project_task', shownProject.taskId]]);
    const onHiddenTask = await seedStaffDocument('hidden-task', [['project_task', hiddenProject.taskId]]);
    await assignBundle('user', ticketUser.user_id, [
      { resourceType: 'ticket', templateKey: 'selected_boards', config: { selectedBoardIds: [boardA] } },
    ]);
    await assignBundle('user', projectUser.user_id, [
      { resourceType: 'project', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } },
    ]);

    await withoutDrift(async () => {
      await expectExactly(ticketUser, DOC_TERM, ['document'], [plain, onShownTicket, onShownTask, onHiddenTask]);
      await expectExactly(projectUser, DOC_TERM, ['document'], [plain, onShownTicket, onHiddenTicket, onShownTask]);
    });
  }, HOOK_TIMEOUT);
});
