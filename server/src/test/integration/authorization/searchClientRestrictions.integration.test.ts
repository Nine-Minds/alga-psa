/**
 * T018 (S17, F028-F031): app search respects client and board restrictions.
 *
 * Seeds three clients, each with a contact, an interaction, a ticket (on its own board), a document
 * and a time entry, plus legacy (unscoped) index rows for all of them. Then:
 *  - the per-tenant re-index fills client_scope_id from the tenant table manifest,
 *  - a subject whose bundle restricts clients to two of the three searches through the real
 *    runAppSearch (resolveClientAccess -> ACL predicate -> per-row verifiers) and never gets the third client's records,
 *  - a subject whose bundle restricts ticket boards gets tickets of those boards only,
 *  - strict-type records with no client scope are hidden from narrowed subjects and shown to unrestricted ones,
 *  - a second re-index run changes nothing,
 *  - readers of the index outside runAppSearch (smart search, the chat search tool) get the same
 *    narrowed principal from resolveSearchPrincipal.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { TestContext } from '../../../../test-utils/testContext';
import { createClient, createUser } from '../../../../test-utils/testDataFactory';

const dbMocks = vi.hoisted(() => ({ knex: undefined as unknown }));

// The re-index job and REST search controller open tenant connections; in the test they must use the suite database.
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
import { createAssetReadContext, filterReadableAssets } from '@alga-psa/authorization/assetReadAuthorization';
import { resolveClientAccess, resolveSearchPrincipal, runAppSearch, runAppTypeahead } from '@alga-psa/search/runAppSearch';
import { aclPredicateSql } from '@alga-psa/search/acl';
import { getIndexer } from '@alga-psa/search';
import { upsertSearchDoc } from '@alga-psa/search/upsert';
import { SEARCH_OBJECT_TYPES, type IUserWithRoles, type SearchObjectType } from '@alga-psa/types';
import { searchClientScopeReindexHandler } from '../../../lib/jobs/handlers/searchClientScopeReindexHandler';
import { ApiSearchController } from '../../../lib/api/controllers/ApiSearchController';

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 900_000;
const TERM = 'zorblaxsearchterm';

const SEARCH_PERMISSIONS = [
  ['client', 'read'],
  ['contact', 'read'],
  ['user', 'read'],
  ['ticket', 'read'],
  ['project', 'read'],
  ['asset', 'read'],
  ['sales_order', 'read'],
  ['purchase_order', 'read'],
  ['inventory', 'read'],
  ['invoice', 'read'],
  ['contract', 'read'],
  ['interaction', 'read'],
  ['document', 'read'],
  ['kb', 'read'],
  ['service_catalog', 'read'],
  ['service_request', 'read'],
  ['workflow_task', 'read'],
  ['user_schedule', 'read'],
  ['time', 'read'],
] as const;
const ALL_TYPES: SearchObjectType[] = ['client', 'contact', 'ticket', 'interaction', 'document', 'time_entry'];
const CLIENT_RESOURCES = ['client', 'contact', 'ticket', 'interaction', 'document', 'time_entry', 'project', 'asset'];

interface Seeded {
  clientId: string;
  boardId: string;
  contactId: string;
  ticketId: string;
  interactionId: string;
  documentId: string;
  timeEntryId: string;
}

describe('search respects client and board restrictions (T018)', () => {
  let ctx: TestContext;
  let db: Knex;
  let tenant: string;
  let a: Seeded;
  let b: Seeded;
  let c: Seeded;
  let orphanDocumentId: string;
  let restrictedUser: IUserWithRoles;
  let boardUser: IUserWithRoles;
  let unrestrictedUser: IUserWithRoles;
  let closedTicketUser: IUserWithRoles;
  let assetOnlyUser: IUserWithRoles;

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
    await seed();
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await helpers.afterEach();
  }, HOOK_TIMEOUT);

  const table = (name: string) => tenantDb(db, tenant).table(name);
  const insertRow = (name: string, row: Record<string, unknown>) => db(name).insert({ tenant, ...row });

  async function seedClientRecords(label: string, timeEntryOwnerId: string): Promise<Seeded> {
    const clientId = await createClient(db, tenant, `${TERM} ${label} client`);
    const boardId = randomUUID();
    await insertRow('boards', { board_id: boardId, board_name: `${label} board` });
    const contactId = randomUUID();
    await insertRow('contacts', { contact_name_id: contactId, full_name: `${TERM} ${label} contact`, client_id: clientId });
    const ticketId = randomUUID();
    await insertRow('tickets', {
      ticket_id: ticketId,
      ticket_number: `S17-${label}-${randomUUID().slice(0, 6)}`,
      title: `${TERM} ${label} ticket`,
      client_id: clientId,
      board_id: boardId,
    });
    const typeId = randomUUID();
    await insertRow('interaction_types', { type_id: typeId, type_name: `Call ${label} ${typeId.slice(0, 6)}` });
    const interactionId = randomUUID();
    await insertRow('interactions', {
      interaction_id: interactionId,
      type_id: typeId,
      user_id: ctx.user.user_id,
      client_id: clientId,
      title: `${TERM} ${label} interaction`,
    });
    const documentId = randomUUID();
    await insertRow('documents', {
      document_id: documentId,
      document_name: `${TERM} ${label} document`,
      user_id: ctx.user.user_id,
      created_by: ctx.user.user_id,
    });
    await insertRow('document_associations', {
      association_id: randomUUID(),
      document_id: documentId,
      entity_id: clientId,
      entity_type: 'client',
    });
    const timeEntryId = randomUUID();
    await insertRow('time_entries', {
      entry_id: timeEntryId,
      // Time-entry search rows are visible to their owner only, so the narrowed subject owns them:
      // what hides the third client's entry from that subject is the client scope, not ownership.
      user_id: timeEntryOwnerId,
      work_item_id: ticketId,
      work_item_type: 'ticket',
      start_time: new Date('2026-01-05T09:00:00Z'),
      end_time: new Date('2026-01-05T10:00:00Z'),
      work_date: '2026-01-05',
      work_timezone: 'UTC',
      notes: `${TERM} ${label} time entry`,
    });
    return { clientId, boardId, contactId, ticketId, interactionId, documentId, timeEntryId };
  }

  /** A pre-S17 index row: the indexer's document with no client scope. */
  async function indexAsLegacy(objectType: SearchObjectType, objectId: string): Promise<void> {
    const indexer = getIndexer(objectType)!;
    const doc = await indexer.loadOne(db, tenant, objectId);
    expect(doc, `${objectType} ${objectId} indexes`).not.toBeNull();
    // Tickets already carry their scope in the indexer; clear it to stand in for a row written before S17.
    await upsertSearchDoc(db, { ...doc!, acl: { ...doc!.acl, clientScopeId: undefined } });
  }

  async function seedUser(label: string): Promise<IUserWithRoles> {
    const userId = await createUser(db, tenant, { first_name: label });
    const roleId = randomUUID();
    await insertRow('roles', { role_id: roleId, role_name: `${label}-search-role`, msp: true, client: false });
    for (const [resource, action] of SEARCH_PERMISSIONS) {
      const permissionId = randomUUID();
      await insertRow('permissions', { permission_id: permissionId, resource, action, msp: true, client: false });
      await insertRow('role_permissions', { role_id: roleId, permission_id: permissionId });
    }
    await insertRow('user_roles', { user_id: userId, role_id: roleId });
    const row = await table('users').where({ user_id: userId }).first();
    return { ...row, roles: [{ role_id: roleId }] } as unknown as IUserWithRoles;
  }

  async function restrictUser(
    user: IUserWithRoles,
    rules: Array<{ resourceType: string; templateKey: string; config: Record<string, unknown> }>,
    baseline?: 'open' | 'closed',
  ): Promise<void> {
    const created = await createAuthorizationBundle(db, { tenant, name: `S17-${randomUUID()}`, actorUserId: ctx.user.user_id });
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
    await publishBundleRevision(db as any, { tenant, bundleId: created.bundleId, revisionId: created.revisionId, actorUserId: ctx.user.user_id, ...(baseline ? { baseline } : {}) });
    await createBundleAssignment(db, { tenant, bundleId: created.bundleId, targetType: 'user', targetId: user.user_id, actorUserId: ctx.user.user_id });
  }

  async function seed(): Promise<void> {
    restrictedUser = await seedUser('restricted');
    boardUser = await seedUser('boards');
    unrestrictedUser = await seedUser('unrestricted');
    closedTicketUser = await seedUser('closedticket');
    assetOnlyUser = await seedUser('assetonly');
    a = await seedClientRecords('alpha', restrictedUser.user_id);
    b = await seedClientRecords('bravo', restrictedUser.user_id);
    c = await seedClientRecords('charlie', restrictedUser.user_id);

    // A document nobody linked to a client: a strict type with no client scope.
    orphanDocumentId = randomUUID();
    await insertRow('documents', {
      document_id: orphanDocumentId,
      document_name: `${TERM} orphan document`,
      user_id: ctx.user.user_id,
      created_by: ctx.user.user_id,
    });

    for (const s of [a, b, c]) {
      await indexAsLegacy('client', s.clientId);
      await indexAsLegacy('contact', s.contactId);
      await indexAsLegacy('ticket', s.ticketId);
      await indexAsLegacy('interaction', s.interactionId);
      await indexAsLegacy('document', s.documentId);
      await indexAsLegacy('time_entry', s.timeEntryId);
    }
    await indexAsLegacy('document', orphanDocumentId);

    await restrictUser(
      restrictedUser,
      CLIENT_RESOURCES.map((resourceType) => ({
        resourceType,
        templateKey: 'selected_clients',
        config: { selectedClientIds: [a.clientId, b.clientId] },
      })),
    );
    await restrictUser(
      closedTicketUser,
      [{ resourceType: 'ticket', templateKey: 'selected_clients', config: { selectedClientIds: [a.clientId] } }],
      'closed',
    );
    await restrictUser(assetOnlyUser, [
      { resourceType: 'asset', templateKey: 'selected_clients', config: { selectedClientIds: [a.clientId] } },
    ]);
    await restrictUser(boardUser, [
      { resourceType: 'ticket', templateKey: 'selected_boards', config: { selectedBoardIds: [a.boardId] } },
    ]);
  }

  const search = (user: IUserWithRoles) =>
    runWithTenant(tenant, () => runAppSearch(db, tenant, user, { query: TERM, types: ALL_TYPES, limit: 100 } as any));

  const idsOf = async (user: IUserWithRoles) => new Set((await search(user)).results.map((row) => row.id));

  const scopes = async () =>
    (await table('app_search_index').select('object_type', 'object_id', 'client_scope_id').orderBy('object_id'))
      .map((row: any) => `${row.object_type}:${row.object_id}:${row.client_scope_id ?? 'null'}`);

  const reindex = () => runWithTenant(tenant, () => searchClientScopeReindexHandler({ tenantId: tenant, batchSize: 2 }));

  const everythingOf = (s: Seeded) => [s.clientId, s.contactId, s.ticketId, s.interactionId, s.documentId, s.timeEntryId];

  it('fills client scope on existing rows, and a second run changes nothing', async () => {
    const before = await scopes();
    expect(before.every((row) => row.endsWith(':null'))).toBe(true);

    await reindex();
    const once = await scopes();
    for (const s of [a, b, c]) {
      for (const [type, id] of [
        ['client', s.clientId],
        ['contact', s.contactId],
        ['ticket', s.ticketId],
        ['interaction', s.interactionId],
        ['document', s.documentId],
        ['time_entry', s.timeEntryId],
      ] as const) {
        expect(once).toContain(`${type}:${id}:${s.clientId}`);
      }
    }
    expect(once).toContain(`document:${orphanDocumentId}:null`);

    await reindex();
    expect(await scopes()).toEqual(once);
  }, HOOK_TIMEOUT);

  it('a subject restricted to two clients never gets a record of the third', async () => {
    await reindex();
    // Tickets keep their own indexer's scope; re-run it the way a live TICKET_UPDATED event would.
    for (const s of [a, b, c]) {
      const doc = await getIndexer('ticket')!.loadOne(db, tenant, s.ticketId);
      await upsertSearchDoc(db, doc!);
    }

    const seen = await idsOf(restrictedUser);
    for (const id of [...everythingOf(a), ...everythingOf(b)]) expect(seen.has(id), `visible ${id}`).toBe(true);
    for (const id of everythingOf(c)) expect(seen.has(id), `hidden ${id}`).toBe(false);

    const result = await search(restrictedUser);
    // Counts agree with the page: nothing of client three is counted either.
    expect(result.totalCount).toBe(result.results.length);

    // The second run of the job leaves the narrowed subject's results as they were.
    await reindex();
    expect(await idsOf(restrictedUser)).toEqual(seen);
  }, HOOK_TIMEOUT);

  it('a subject restricted to selected boards gets tickets of those boards only', async () => {
    await reindex();
    for (const s of [a, b, c]) {
      const doc = await getIndexer('ticket')!.loadOne(db, tenant, s.ticketId);
      await upsertSearchDoc(db, doc!);
    }

    const seen = await idsOf(boardUser);
    expect(seen.has(a.ticketId)).toBe(true);
    expect(seen.has(b.ticketId)).toBe(false);
    expect(seen.has(c.ticketId)).toBe(false);
    // The board restriction names tickets only: other types stay visible to this subject.
    expect(seen.has(c.contactId)).toBe(true);
  }, HOOK_TIMEOUT);

  it('readers outside runAppSearch get the same narrowed principal, client and board', async () => {
    await reindex();
    for (const s of [a, b, c]) {
      const doc = await getIndexer('ticket')!.loadOne(db, tenant, s.ticketId);
      await upsertSearchDoc(db, doc!);
    }

    // The shape smart search reads the index in: aliased `s`, filtered by the principal's predicate.
    const readableTickets = async (user: IUserWithRoles) => {
      const principal = await runWithTenant(tenant, () => resolveSearchPrincipal(db, tenant, user));
      const acl = aclPredicateSql(principal);
      const rows = await tenantDb(db, tenant)
        .table('app_search_index as s')
        .where('s.object_type', 'ticket')
        .whereRaw(acl.sql, acl.bindings)
        .select('s.object_id');
      return new Set(rows.map((row: { object_id: string }) => row.object_id));
    };

    const restricted = await readableTickets(restrictedUser);
    expect([a.ticketId, b.ticketId].every((id) => restricted.has(id))).toBe(true);
    expect(restricted.has(c.ticketId)).toBe(false);

    const boards = await readableTickets(boardUser);
    expect(boards.has(a.ticketId)).toBe(true);
    expect(boards.has(b.ticketId) || boards.has(c.ticketId)).toBe(false);

    const unrestricted = await readableTickets(unrestrictedUser);
    expect([a, b, c].every((s) => unrestricted.has(s.ticketId))).toBe(true);
  }, HOOK_TIMEOUT);

  it('hides strict-type records with no client scope from narrowed subjects, not from unrestricted ones', async () => {
    await reindex();

    expect((await idsOf(unrestrictedUser)).has(orphanDocumentId)).toBe(true);
    expect((await idsOf(restrictedUser)).has(orphanDocumentId)).toBe(false);

    // Before the job has run, the same holds for every unscoped row: narrowed subjects see none of them.
    await table('app_search_index').whereIn('object_type', ['client', 'contact', 'interaction', 'document', 'time_entry']).update({ client_scope_id: null });
    const narrowed = await idsOf(restrictedUser);
    for (const s of [a, b, c]) for (const id of [s.clientId, s.contactId, s.interactionId, s.documentId, s.timeEntryId]) {
      expect(narrowed.has(id), `unscoped ${id}`).toBe(false);
    }
    const unrestricted = await idsOf(unrestrictedUser);
    for (const s of [a, b, c]) expect(unrestricted.has(s.documentId)).toBe(true);
  }, HOOK_TIMEOUT);

  async function reindexTickets(): Promise<void> {
    await reindex();
    for (const s of [a, b, c]) {
      const doc = await getIndexer('ticket')!.loadOne(db, tenant, s.ticketId);
      await upsertSearchDoc(db, doc!);
    }
  }

  it('a closed bundle naming only ticket read for client A still returns client A tickets', async () => {
    await reindexTickets();
    const seen = await idsOf(closedTicketUser);
    expect(seen.has(a.ticketId)).toBe(true);
    expect(seen.has(b.ticketId)).toBe(false);
    expect(seen.has(c.ticketId)).toBe(false);
    // The closed baseline denies the resources it does not name, each on its own set.
    for (const id of [a.contactId, a.clientId, a.documentId]) expect(seen.has(id), `closed ${id}`).toBe(false);
  }, HOOK_TIMEOUT);

  it('a bundle restricting only asset leaves ticket, contact and client search of every client alone', async () => {
    await reindexTickets();
    const seen = await idsOf(assetOnlyUser);
    for (const s of [a, b, c]) {
      for (const id of [s.ticketId, s.contactId, s.clientId, s.documentId, s.interactionId]) {
        expect(seen.has(id), `asset-only ${id}`).toBe(true);
      }
    }
  }, HOOK_TIMEOUT);

  it('leaves unrestricted users on the all mode with one probe query and no clients scan', async () => {
    // A tenant that uses no bundle at all.
    await table('authorization_bundle_assignments').del();

    const statements: string[] = [];
    const record = (query: { sql: string }) => statements.push(query.sql);
    db.on('query', record);
    try {
      expect(await runWithTenant(tenant, () => resolveClientAccess(db, tenant, restrictedUser))).toEqual({ mode: 'all' });
    } finally {
      db.removeListener('query', record);
    }
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/from "clients"/i);
  }, HOOK_TIMEOUT);

  it('T002 hides unassigned (NULL-scope) and other-client assets under a selected-clients asset bundle and agrees with canonical asset read', async () => {
    const assetTerm = 'assetscopetestterm';
    const assetAId = randomUUID();
    const assetBId = randomUUID();
    const unassignedIndexAssetId = randomUUID();

    await insertRow('assets', {
      asset_id: assetAId,
      asset_tag: `TAG-A-${assetAId.slice(0, 6)}`,
      name: `${assetTerm} alpha workstation`,
      serial_number: `SN-A-${assetAId.slice(0, 6)}`,
      status: 'active',
      asset_type: 'workstation',
      client_id: a.clientId,
      ownership: 'client',
    });
    await insertRow('assets', {
      asset_id: assetBId,
      asset_tag: `TAG-B-${assetBId.slice(0, 6)}`,
      name: `${assetTerm} bravo workstation`,
      serial_number: `SN-B-${assetBId.slice(0, 6)}`,
      status: 'active',
      asset_type: 'workstation',
      client_id: b.clientId,
      ownership: 'client',
    });

    const docA = await getIndexer('asset')!.loadOne(db, tenant, assetAId);
    const docB = await getIndexer('asset')!.loadOne(db, tenant, assetBId);
    await upsertSearchDoc(db, docA!);
    await upsertSearchDoc(db, docB!);
    // Legacy/unassigned asset index row with NULL client_scope_id (previously leaked via NULL_SCOPE_OR_IN_SET).
    await upsertSearchDoc(db, {
      tenant,
      objectType: 'asset',
      objectId: unassignedIndexAssetId,
      title: `${assetTerm} unassigned asset`,
      url: `/msp/assets/${unassignedIndexAssetId}`,
      acl: { requiredPermission: 'asset:read', clientScopeId: undefined },
      sourceUpdatedAt: new Date(),
    });
    // Also test a real Client-B asset whose index row has a stale NULL client_scope_id.
    await table('app_search_index').where({ object_type: 'asset', object_id: assetBId }).update({ client_scope_id: null });

    const res = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, assetOnlyUser, { query: assetTerm, types: ['asset'], limit: 50 }),
    );
    expect(res.results.map((r) => r.id)).toEqual([assetAId]);
    expect(res.groups.asset).toBe(1);
    expect(res.totalCount).toBe(1);

    // Agrees with canonical filterReadableAssets.
    const assetCtx = await createAssetReadContext(db, tenant, assetOnlyUser);
    const canonical = await filterReadableAssets(db, tenant, assetCtx, [
      { asset_id: assetAId, client_id: a.clientId },
      { asset_id: assetBId, client_id: b.clientId },
      { asset_id: unassignedIndexAssetId, client_id: null },
    ]);
    expect(canonical.map((row) => row.asset_id)).toEqual([assetAId]);
  }, HOOK_TIMEOUT);

  it('T003 closed bundle naming only ticket read denies every other SEARCH_OBJECT_TYPES entry across full search, typeahead, and REST', async () => {
    const closedTerm = 'closedbundlealltypesterm';
    await reindexTickets();

    // Seed an invoice + item + annotation for client A, plus a searchable index row for EVERY SEARCH_OBJECT_TYPES entry.
    const invoiceId = randomUUID();
    const invoiceItemId = randomUUID();
    const invoiceAnnotationId = randomUUID();
    await insertRow('invoices', {
      invoice_id: invoiceId,
      invoice_number: `INV-${invoiceId.slice(0, 8)}`,
      invoice_date: '2026-01-10',
      due_date: '2026-02-10',
      total_amount: 500,
      subtotal: 500,
      tax: 0,
      status: 'draft',
      is_manual: true,
      is_prepayment: false,
      client_id: a.clientId,
      currency_code: 'USD',
      invoice_type: 'standard',
      draft_adjustment_revision: 0,
    });
    await insertRow('invoice_items', {
      item_id: invoiceItemId,
      invoice_id: invoiceId,
      description: `${closedTerm} line item`,
      quantity: 1,
      unit_price: 500,
      total_price: 500,
    });
    await insertRow('invoice_annotations', {
      annotation_id: invoiceAnnotationId,
      invoice_id: invoiceId,
      user_id: ctx.user.user_id,
      content: `${closedTerm} annotation`,
      is_internal: false,
    });

    // Seed a ticket + public comment on client A that SHOULD match.
    const allowedTicketId = randomUUID();
    const allowedCommentId = randomUUID();
    const threadId = randomUUID();
    await insertRow('tickets', {
      ticket_id: allowedTicketId,
      ticket_number: `CLB-${allowedTicketId.slice(0, 6)}`,
      title: `${closedTerm} alpha ticket`,
      client_id: a.clientId,
      board_id: a.boardId,
    });
    await insertRow('comment_threads', {
      thread_id: threadId,
      ticket_id: allowedTicketId,
      root_comment_id: allowedCommentId,
      is_internal: false,
      collaboration_audience: 'requester',
    });
    await insertRow('comments', {
      comment_id: allowedCommentId,
      ticket_id: allowedTicketId,
      thread_id: threadId,
      user_id: ctx.user.user_id,
      note: `${closedTerm} alpha comment`,
      is_internal: false,
      is_resolution: false,
      is_system_generated: false,
      publish_state: 'published',
    });

    const ticketDoc = await getIndexer('ticket')!.loadOne(db, tenant, allowedTicketId);
    const commentDoc = await getIndexer('ticket_comment')!.loadOne(db, tenant, allowedCommentId);
    const invDoc = await getIndexer('invoice')!.loadOne(db, tenant, invoiceId);
    const invItemDoc = await getIndexer('invoice_item')!.loadOne(db, tenant, invoiceItemId);
    const invAnnDoc = await getIndexer('invoice_annotation')!.loadOne(db, tenant, invoiceAnnotationId);
    for (const d of [ticketDoc, commentDoc, invDoc, invItemDoc, invAnnDoc]) {
      await upsertSearchDoc(db, d!);
    }

    // Also seed a matching index row for every remaining SearchObjectType so all 31 types have candidates.
    const alreadySeeded = new Set<SearchObjectType>(['ticket', 'ticket_comment', 'invoice', 'invoice_item', 'invoice_annotation']);
    for (const objectType of SEARCH_OBJECT_TYPES) {
      if (alreadySeeded.has(objectType)) continue;
      await upsertSearchDoc(db, {
        tenant,
        objectType,
        objectId: randomUUID(),
        title: `${closedTerm} ${objectType}`,
        body: `${closedTerm} body ${objectType}`,
        url: `/msp/test/${objectType}`,
        acl: { clientScopeId: a.clientId },
        sourceUpdatedAt: new Date(),
      });
    }

    // 1. Full search across ALL 31 types
    const fullRes = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, closedTicketUser, { query: closedTerm, types: [...SEARCH_OBJECT_TYPES], limit: 100 }),
    );
    expect(new Set(fullRes.results.map((r) => r.type))).toEqual(new Set(['ticket', 'ticket_comment']));
    expect(new Set(fullRes.results.map((r) => r.id))).toEqual(new Set([allowedTicketId, allowedCommentId]));
    expect(fullRes.totalCount).toBe(2);
    for (const objectType of SEARCH_OBJECT_TYPES) {
      if (objectType === 'ticket' || objectType === 'ticket_comment') {
        expect(fullRes.groups[objectType]).toBe(1);
      } else {
        expect(fullRes.groups[objectType], `closed bundle must zero count for ${objectType}`).toBe(0);
      }
    }

    // 2. Typeahead across ALL 31 types
    const typeaheadRes = await runWithTenant(tenant, () =>
      runAppTypeahead(db, tenant, closedTicketUser, { query: closedTerm, types: [...SEARCH_OBJECT_TYPES] }),
    );
    expect(new Set(typeaheadRes.results.map((r) => r.id))).toEqual(new Set([allowedTicketId, allowedCommentId]));
    expect(typeaheadRes.totalCount).toBe(2);

    // 3. REST GET /api/v1/search across ALL 31 types
    const controller = new ApiSearchController();
    const restReq = new NextRequest(
      `http://localhost:3000/api/v1/search?query=${encodeURIComponent(closedTerm)}&types=${SEARCH_OBJECT_TYPES.join(',')}&limit=100`,
      { headers: { 'x-api-key': 'test-key' } },
    );
    vi.spyOn(controller as any, 'authenticate').mockResolvedValue(
      Object.assign(restReq, { context: { tenant, user: closedTicketUser, apiKeyId: null, viaPrincipalUserId: null } }),
    );
    const restResponse = await controller.search()(restReq);
    expect(restResponse.status).toBe(200);
    const restBody = await restResponse.json();
    expect(new Set(restBody.data.results.map((r: any) => r.id))).toEqual(new Set([allowedTicketId, allowedCommentId]));
    expect(restBody.data.groups.invoice).toBe(0);
    expect(restBody.data.groups.invoice_item).toBe(0);
    expect(restBody.data.groups.invoice_annotation).toBe(0);
    expect(restBody.data.totalCount).toBe(2);
  }, HOOK_TIMEOUT);

  it('T006 & T016 portal user finds own client/contact (including location/city), interaction, time_entry, document, schedule_entry after backfill and never client B', async () => {
    const portalTerm = 'portalscopeterm';
    const cityA = 'alphapolisunique';
    const cityB = 'bravopolisunique';

    // Create portal user for Client A with client-flagged permissions for the tested types.
    const portalUserId = await createUser(db, tenant, { first_name: 'PortalAlpha', user_type: 'client' });
    const portalRoleId = randomUUID();
    await insertRow('roles', { role_id: portalRoleId, role_name: 'portal-scope-role', msp: false, client: true });
    for (const [resource, action] of [
      ['client', 'read'],
      ['contact', 'read'],
      ['interaction', 'read'],
      ['time', 'read'],
      ['document', 'read'],
      ['user_schedule', 'read'],
    ] as const) {
      const pid = randomUUID();
      await insertRow('permissions', { permission_id: pid, resource, action, msp: false, client: true });
      await insertRow('role_permissions', { role_id: portalRoleId, permission_id: pid });
    }
    await insertRow('user_roles', { user_id: portalUserId, role_id: portalRoleId });
    const portalRow = await table('users').where({ user_id: portalUserId }).first();
    const portalUser = { ...portalRow, clientId: a.clientId, contact_id: a.contactId, roles: [{ role_id: portalRoleId }] } as unknown as IUserWithRoles;

    // Seed locations + contact_locations for Client A & Client B contacts (T016).
    const locAId = randomUUID();
    const locBId = randomUUID();
    await insertRow('client_locations', {
      location_id: locAId,
      client_id: a.clientId,
      location_name: `${portalTerm} Alpha HQ`,
      address_line1: '100 Alpha Way',
      city: cityA,
      country_code: 'US',
      country_name: 'United States',
    });
    await insertRow('client_locations', {
      location_id: locBId,
      client_id: b.clientId,
      location_name: `${portalTerm} Bravo HQ`,
      address_line1: '200 Bravo Way',
      city: cityB,
      country_code: 'US',
      country_name: 'United States',
    });
    await insertRow('contact_locations', { contact_name_id: a.contactId, location_id: locAId, is_primary: true });
    await insertRow('contact_locations', { contact_name_id: b.contactId, location_id: locBId, is_primary: true });

    // Make documents client-visible for portal read check.
    await table('documents').whereIn('document_id', [a.documentId, b.documentId]).update({ is_client_visible: true });

    // Seed time entries owned by portalUser so ownership doesn't mask client scope.
    const portalTimeA = randomUUID();
    const portalTimeB = randomUUID();
    for (const [entryId, ticketId, label] of [
      [portalTimeA, a.ticketId, 'alpha'],
      [portalTimeB, b.ticketId, 'bravo'],
    ] as const) {
      await insertRow('time_entries', {
        entry_id: entryId,
        user_id: portalUserId,
        work_item_id: ticketId,
        work_item_type: 'ticket',
        start_time: new Date('2026-01-06T09:00:00Z'),
        end_time: new Date('2026-01-06T10:00:00Z'),
        work_date: '2026-01-06',
        work_timezone: 'UTC',
        notes: `${TERM} ${label} portal time`,
      });
    }

    // Seed schedule entries tied to Client A & Client B tickets (F006) assigned to portalUser.
    const schedA = randomUUID();
    const schedB = randomUUID();
    for (const [entryId, ticketId, label] of [
      [schedA, a.ticketId, 'alpha'],
      [schedB, b.ticketId, 'bravo'],
    ] as const) {
      await insertRow('schedule_entries', {
        entry_id: entryId,
        title: `${TERM} ${label} schedule`,
        work_item_id: ticketId,
        work_item_type: 'ticket',
        scheduled_start: new Date('2026-01-06T09:00:00Z'),
        scheduled_end: new Date('2026-01-06T10:00:00Z'),
        status: 'scheduled',
        is_private: false,
        is_all_day: false,
      });
      await insertRow('schedule_entry_assignees', { entry_id: entryId, user_id: portalUserId });
    }

    // Index all as legacy (NULL client_scope_id) first.
    await indexAsLegacy('contact', a.contactId);
    await indexAsLegacy('contact', b.contactId);
    await indexAsLegacy('time_entry', portalTimeA);
    await indexAsLegacy('time_entry', portalTimeB);
    await indexAsLegacy('schedule_entry', schedA);
    await indexAsLegacy('schedule_entry', schedB);

    const portalTypes: SearchObjectType[] = ['client', 'contact', 'interaction', 'time_entry', 'document', 'schedule_entry'];

    // Before backfill: legacy NULL-scope rows are hidden (fail closed).
    const beforeBackfill = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: TERM, types: portalTypes, limit: 100 }),
    );
    expect(beforeBackfill.results).toEqual([]);
    expect(beforeBackfill.totalCount).toBe(0);

    // Run backfill once, verify idempotency on second run.
    await reindex();
    const afterFirst = await scopes();
    expect(afterFirst).toContain(`schedule_entry:${schedA}:${a.clientId}`);
    expect(afterFirst).toContain(`schedule_entry:${schedB}:${b.clientId}`);
    await reindex();
    expect(await scopes()).toEqual(afterFirst);

    // After backfill: portal user finds ONLY Client A records across all 6 types.
    const afterBackfill = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: TERM, types: portalTypes, limit: 100 }),
    );
    const seenIds = new Set(afterBackfill.results.map((r) => r.id));
    for (const id of [a.clientId, a.contactId, a.interactionId, portalTimeA, a.documentId, schedA]) {
      expect(seenIds.has(id), `portal user should see Client A record ${id}`).toBe(true);
    }
    for (const id of [b.clientId, b.contactId, b.interactionId, portalTimeB, b.documentId, schedB]) {
      expect(seenIds.has(id), `portal user must NOT see Client B record ${id}`).toBe(false);
    }
    expect(afterBackfill.totalCount).toBe(afterBackfill.results.length);

    // T016: Client A portal user searching Client B's contact name or location/city gets 0 hits and 0 counts;
    // searching Client A's location/city finds Client A's contact.
    const cityASearch = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: cityA, types: ['contact'], limit: 50 }),
    );
    expect(cityASearch.results.map((r) => r.id)).toEqual([a.contactId]);
    expect(cityASearch.groups.contact).toBe(1);

    const cityBSearch = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: cityB, types: ['contact'], limit: 50 }),
    );
    expect(cityBSearch.results).toEqual([]);
    expect(cityBSearch.groups.contact).toBe(0);
    expect(cityBSearch.totalCount).toBe(0);

    const bravoNameSearch = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: 'bravo contact', types: ['contact'], limit: 50 }),
    );
    expect(bravoNameSearch.results).toEqual([]);
    expect(bravoNameSearch.groups.contact).toBe(0);
  }, HOOK_TIMEOUT);

  it('T008 excludes project_task_comment for client-portal principals while internal users still find task comments', async () => {
    const taskCommentTerm = 'internalmsptaskcommentsecret';
    const projectAId = randomUUID();
    const phaseAId = randomUUID();
    const taskAId = randomUUID();
    const commentAId = randomUUID();
    const threadAId = randomUUID();

    const existingProjStatus = await table('statuses').where({ status_type: 'project' }).first<{ status_id: string }>('status_id');
    const projectStatusId = existingProjStatus?.status_id ?? randomUUID();
    if (!existingProjStatus) {
      await insertRow('statuses', {
        status_id: projectStatusId,
        name: `Active-${projectStatusId.slice(0, 6)}`,
        status_type: 'project',
        order_number: 999,
      });
    }

    await insertRow('projects', {
      project_id: projectAId,
      project_number: `PRJ-${projectAId.slice(0, 6)}`,
      project_name: 'Alpha Migration Project',
      status: projectStatusId,
      wbs_code: `WBS-${projectAId.slice(0, 8)}`,
      client_id: a.clientId,
    });
    await insertRow('project_phases', {
      phase_id: phaseAId,
      project_id: projectAId,
      phase_name: 'Phase 1',
      status: 'active',
      order_number: 1,
      wbs_code: '1.1',
    });
    await insertRow('project_tasks', {
      task_id: taskAId,
      phase_id: phaseAId,
      task_name: 'Cutover Task',
      wbs_code: '1.1.1',
      task_type_key: 'task',
    });
    await insertRow('comment_threads', {
      thread_id: threadAId,
      project_task_id: taskAId,
      root_comment_id: commentAId,
      is_internal: true,
    });
    await insertRow('project_task_comments', {
      task_comment_id: commentAId,
      task_id: taskAId,
      thread_id: threadAId,
      user_id: ctx.user.user_id,
      author_type: 'internal',
      note: `${taskCommentTerm} internal MSP discussion`,
      markdown_content: `${taskCommentTerm} internal MSP discussion`,
    });

    const doc = await getIndexer('project_task_comment')!.loadOne(db, tenant, commentAId);
    expect(doc).not.toBeNull();
    await upsertSearchDoc(db, doc!);

    // A second project of the same client that a contact-scoped portal user cannot see: it is a colleague's.
    const colleagueId = randomUUID();
    const hiddenProjectId = randomUUID();
    const hiddenPhaseId = randomUUID();
    const hiddenTaskId = randomUUID();
    const hiddenCommentId = randomUUID();
    const hiddenThreadId = randomUUID();
    const groupId = randomUUID();
    await insertRow('contacts', { contact_name_id: colleagueId, full_name: 'Alpha colleague', client_id: a.clientId });
    await insertRow('client_portal_visibility_groups', {
      group_id: groupId, client_id: a.clientId, name: 'Own projects only',
      ticket_scope: 'contact', asset_scope: 'contact', project_scope: 'contact',
    });
    await insertRow('client_portal_visibility_group_contacts', { group_id: groupId, contact_name_id: a.contactId });
    await table('projects').where({ project_id: projectAId }).update({ contact_name_id: a.contactId });
    await insertRow('projects', {
      project_id: hiddenProjectId, project_number: `PRJ-${hiddenProjectId.slice(0, 6)}`, project_name: 'Alpha Private Project',
      status: projectStatusId, wbs_code: `WBS-${hiddenProjectId.slice(0, 8)}`, client_id: a.clientId, contact_name_id: colleagueId,
    });
    await insertRow('project_phases', {
      phase_id: hiddenPhaseId, project_id: hiddenProjectId, phase_name: 'Phase 1', status: 'active', order_number: 1, wbs_code: '1.1',
    });
    await insertRow('project_tasks', {
      task_id: hiddenTaskId, phase_id: hiddenPhaseId, task_name: 'Private Task', wbs_code: '1.1.1', task_type_key: 'task',
    });
    await insertRow('comment_threads', {
      thread_id: hiddenThreadId, project_task_id: hiddenTaskId, root_comment_id: hiddenCommentId, is_internal: true,
    });
    await insertRow('project_task_comments', {
      task_comment_id: hiddenCommentId, task_id: hiddenTaskId, thread_id: hiddenThreadId, user_id: ctx.user.user_id,
      author_type: 'internal', note: `${taskCommentTerm} on the private project`,
      markdown_content: `${taskCommentTerm} on the private project`,
    });
    await upsertSearchDoc(db, (await getIndexer('project_task_comment')!.loadOne(db, tenant, hiddenCommentId))!);
    for (const projectId of [projectAId, hiddenProjectId]) {
      await upsertSearchDoc(db, (await getIndexer('project')!.loadOne(db, tenant, projectId))!);
    }

    // Seed portal user with project:read for Client A.
    const portalUserId = await createUser(db, tenant, { first_name: 'PortalProj', user_type: 'client' });
    const portalRoleId = randomUUID();
    const permId = randomUUID();
    await insertRow('roles', { role_id: portalRoleId, role_name: 'portal-proj-role', msp: false, client: true });
    await insertRow('permissions', { permission_id: permId, resource: 'project', action: 'read', msp: false, client: true });
    await insertRow('role_permissions', { role_id: portalRoleId, permission_id: permId });
    await insertRow('user_roles', { user_id: portalUserId, role_id: portalRoleId });
    const portalRow = await table('users').where({ user_id: portalUserId }).first();
    const portalUser = { ...portalRow, clientId: a.clientId, contact_id: a.contactId, roles: [{ role_id: portalRoleId }] } as unknown as IUserWithRoles;

    const portalRes = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: taskCommentTerm, types: ['project_task_comment'], limit: 20 }),
    );
    expect(portalRes.results).toEqual([]);
    expect(portalRes.groups.project_task_comment).toBe(0);
    expect(portalRes.totalCount).toBe(0);
    expect((await runWithTenant(tenant, () =>
      runAppTypeahead(db, tenant, portalUser, { query: taskCommentTerm, types: ['project_task_comment'] }),
    )).totalCount).toBe(0);

    // The portal user does see the project assigned to them, and not the colleague's.
    const projects = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, portalUser, { query: 'Alpha', types: ['project'], limit: 20 }),
    );
    expect(projects.results.map((r) => r.id)).toEqual([projectAId]);
    expect(projects.totalCount).toBe(1);

    // Internal user with project:read still finds the task comment.
    const internalRes = await runWithTenant(tenant, () =>
      runAppSearch(db, tenant, unrestrictedUser, { query: taskCommentTerm, types: ['project_task_comment'], limit: 20 }),
    );
    expect(internalRes.results.map((r) => r.id).sort()).toEqual([commentAId, hiddenCommentId].sort());
    expect(internalRes.groups.project_task_comment).toBe(2);
  }, HOOK_TIMEOUT);
});
