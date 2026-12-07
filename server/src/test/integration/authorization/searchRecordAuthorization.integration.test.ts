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
import { getIndexer } from '@alga-psa/search';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import {
  resolveSearchPrincipal,
  runAppSearch,
  runAppTypeaheadSearch,
  type SearchPrincipalInput,
} from '@alga-psa/search/runAppSearch';
import type { IUserWithRoles, SearchObjectType } from '@alga-psa/types';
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

      // Searching commonTerm finds ONLY the visible board/client comment (not hidden board/client tickets or comments),
      // and the returned comment's title/subtitle/snippet NEVER restore the redacted ticket title.
      const visibleSearch = await runWithTenant(tenant, () =>
        runAppSearch(db, tenant, tech, { query: commonTerm, types: ['ticket', 'ticket_comment'], limit: 50 }),
      );
      expect(visibleSearch.results.map((r) => r.id)).toEqual([visibleCommentId]);
      expect(visibleSearch.groups.ticket).toBe(0);
      expect(visibleSearch.groups.ticket_comment).toBe(1);
      expect(visibleSearch.totalCount).toBe(1);
      for (const row of visibleSearch.results) {
        expect(row.title).not.toContain(redactedTitleSecret);
        expect(row.subtitle ?? '').not.toContain(redactedTitleSecret);
        expect(row.snippet ?? '').not.toContain(redactedTitleSecret);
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
      portal_visibility_group_id: visGroupId,
      is_client_admin: false,
      contact_kind: 'person',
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
      runAppTypeaheadSearch(db, tenant, portalUser, { query: portalTicketTerm, types: ['ticket', 'ticket_comment'] }),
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
      loadTicketCandidates(db as Knex.Transaction, tenant, closedUser, [ticketA, ticketB]),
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
      await runWithTenant(tenant, () => loadTicketCandidates(db as Knex.Transaction, tenant, missingViaContext, [ticketA])),
    ).toEqual([]);
    expect(
      await runWithTenant(tenant, () => loadProjectCandidates(db as Knex.Transaction, tenant, missingViaContext, [projectA])),
    ).toEqual([]);
    const faultPrincipal = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, missingViaContext));
    expect(faultPrincipal.scopeFault).toBe(true);
    expect(faultPrincipal.clientAccess).toEqual({ mode: 'denied' });
  }, HOOK_TIMEOUT);
});
