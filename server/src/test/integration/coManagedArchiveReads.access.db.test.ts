/**
 * Archive reads (list, history, file) follow the same client/ticket/co_management read policy as live
 * management reads: an actor whose bundle excludes the archived client cannot see, open or download it.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeCoManagedRelationship, CoManagedSharedWorkError, finalizeCoManagedArchive, getCoManagedArchiveHistory, listCoManagedArchives,
  readCoManagedArchiveFile, retainFile, type CoManagedSessionActor } from '@alga-psa/co-managed';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { createClient } from '../../../test-utils/testDataFactory';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { actorFor, seedBoundaryFixture, type BoundaryFixture } from './coManagedArchiveBoundaryCases';

const describeDb = await describeWithDb();
const { retainedBytes } = vi.hoisted(() => ({ retainedBytes: new Uint8Array(Buffer.from('actual retained file')) }));
vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: { createProvider: async () => ({ download: async () => retainedBytes,
    upload: async (bytes: Uint8Array, path: string) => ({ path, size: bytes.length }) }) },
}));

describeDb('co-managed archive reads honour the actor’s client scope', { shuffle: false }, () => {
  let db: Knex; let f: BoundaryFixture; let otherClient: string; let operationId: string; let archiveFileId: string;
  const reads: Array<[string, string]> = [['co_management', 'read'], ['client', 'read'], ['ticket', 'read']];

  const bundleFor = async (actor: CoManagedSessionActor, resource: 'client' | 'ticket', config: Record<string, unknown>, constraintKey?: string) => {
    const bundle = await createAuthorizationBundle(db, { tenant: f.msp, name: `scope-${randomUUID().slice(0, 6)}`, actorUserId: f.mspAdmin.userId });
    await upsertBundleRule(db, { tenant: f.msp, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: resource, action: 'read',
      templateKey: resource === 'client' ? 'selected_clients' : 'selected_boards', config, constraintKey, actorUserId: f.mspAdmin.userId });
    await publishBundleRevision(db as any, { tenant: f.msp, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: f.mspAdmin.userId });
    await createBundleAssignment(db, { tenant: f.msp, bundleId: bundle.bundleId, targetType: 'user', targetId: actor.userId, actorUserId: f.mspAdmin.userId });
  };
  const reader = async (resource: 'client' | 'ticket' | null, config: Record<string, unknown> = {}) => {
    const actor = await actorFor(db, f.msp, reads);
    if (resource) await bundleFor(actor, resource, config);
    return actor;
  };
  const sees = async (actor: CoManagedSessionActor) => (await listCoManagedArchives(db, actor)).items;

  beforeAll(async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    db = await createTestDbConnection({ databaseName: 'l7a_archive_reads_access_test' });
    f = await seedBoundaryFixture(db);
    otherClient = await createClient(db, f.msp, 'Unrelated client');
    const clientId = randomUUID(), boardId = randomUUID(), statusId = randomUUID(), priorityId = randomUUID();
    await db('clients').insert({ tenant: f.customer, client_id: clientId, client_name: 'Customer side', billing_cycle: 'monthly', is_tax_exempt: false });
    await db('boards').insert({ tenant: f.customer, board_id: boardId, board_name: 'B', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant: f.customer, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket', color: '#777777', order_number: 10, created_by: f.customerAdmin.userId });
    await db('statuses').insert({ tenant: f.customer, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: f.customerAdmin.userId });
    await db('tickets').insert({ tenant: f.customer, ticket_id: f.resourceId, ticket_number: `ACC-${randomUUID()}`, title: 'Access', client_id: clientId, board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: f.customerAdmin.userId });
    await db('co_management_ticket_work').insert({ tenant: f.customer, relationship_id: f.relationshipId, ticket_id: f.resourceId, work_id: randomUUID(), revision: 1,
      responsibility: 'customer', can_collaborate: true, first_escalated_at: new Date(), last_transition_at: new Date() });
    const threadId = f.fileThreadId, commentId = f.fileCommentId, attachmentId = randomUUID();
    await db('comment_threads').insert({ tenant: f.customer, thread_id: threadId, ticket_id: f.resourceId, root_comment_id: commentId, is_internal: true, collaboration_audience: 'shared_it', created_by: f.customerAdmin.userId });
    await db('comments').insert({ tenant: f.customer, comment_id: commentId, thread_id: threadId, ticket_id: f.resourceId, user_id: f.customerAdmin.userId, author_type: 'internal', note: 'c', is_internal: true, is_resolution: false });
    const hash = createHash('sha256').update(retainedBytes).digest('hex');
    await db('co_management_conversation_attachments').insert({ tenant: f.customer, attachment_id: attachmentId, customer_tenant: f.customer, relationship_id: f.relationshipId,
      ticket_id: f.resourceId, thread_id: threadId, comment_id: commentId, actor_tenant: f.customer, actor_user_id: f.customerAdmin.userId, file_name: 'handoff.txt', mime_type: 'text/plain',
      file_size: retainedBytes.length, content_hash: hash, request_hash: 'b'.repeat(64), storage_path: `co-management/${f.customer}/${attachmentId}`, status: 'ready', ready_at: new Date(), draft_operation_id: null });
    await db.transaction(trx => retainFile(trx, { tenant: f.msp, sourceTenant: f.customer, fileId: attachmentId, hash, relationshipId: f.relationshipId, clientId: f.sponsorClient, audience: 'shared_it' }));
    operationId = randomUUID();
    await closeCoManagedRelationship(db, f.mspAdmin, { customerTenant: f.customer, relationshipId: f.relationshipId }, { operationId, expectedRevision: 1, reason: 'departure' }, finalizeCoManagedArchive);
    archiveFileId = (await getCoManagedArchiveHistory(db, f.mspAdmin, operationId)).files[0].archiveFileId;
  }, 300_000);
  afterAll(async () => { await db?.destroy(); });

  it('an unrestricted reader lists, opens and downloads the archive (once, with its client name)', async () => {
    const items = await sees(f.mspAdmin);
    expect(items).toEqual([expect.objectContaining({ operationId, clientName: expect.any(String) })]);
    expect((await getCoManagedArchiveHistory(db, f.mspAdmin, operationId)).entries.length).toBeGreaterThan(0);
    expect(await readCoManagedArchiveFile(db, f.mspAdmin, archiveFileId)).toMatchObject({ fileName: 'handoff.txt' });
  });

  it('a bundle that excludes the archived client hides the archive from list, history and file', async () => {
    const actor = await reader('client', { selectedClientIds: [otherClient] });
    expect(await sees(actor)).toEqual([]);
    await expect(getCoManagedArchiveHistory(db, actor, operationId)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(await readCoManagedArchiveFile(db, actor, archiveFileId)).toBeNull();
  });

  it('a bundle that includes the client keeps access', async () => {
    const actor = await reader('client', { selectedClientIds: [f.sponsorClient] });
    expect(await sees(actor)).toHaveLength(1);
    expect((await getCoManagedArchiveHistory(db, actor, operationId)).archive.operationId).toBe(operationId);
    expect(await readCoManagedArchiveFile(db, actor, archiveFileId)).not.toBeNull();
  });

  it('board-narrowed ticket rules fail closed (a sealed archive has no board)', async () => {
    const actor = await reader('ticket', { selectedBoardIds: [randomUUID()] });
    expect(await sees(actor)).toEqual([]);
    await expect(getCoManagedArchiveHistory(db, actor, operationId)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(await readCoManagedArchiveFile(db, actor, archiveFileId)).toBeNull();
  });

  it('redacted client names project a null name; redacted client ids deny every row', async () => {
    const named = await actorFor(db, f.msp, reads);
    await bundleFor(named, 'client', { selectedClientIds: [f.sponsorClient], redactedFields: ['client_name'] });
    expect(await sees(named)).toEqual([expect.objectContaining({ operationId, clientName: null })]);
    const ids = await actorFor(db, f.msp, reads);
    await bundleFor(ids, 'client', { selectedClientIds: [f.sponsorClient], redactedFields: ['client_id'] });
    expect(await sees(ids)).toEqual([]);
    expect(await readCoManagedArchiveFile(db, ids, archiveFileId)).toBeNull();
  });

  // closeCoManagedRelationship always seals (relationshipClosure.ts), and sealCoManagedArchive writes the
  // manifest even when the relationship has no participation evidence. Such an archive has no sponsor-side
  // client record to authorize against, so it is withheld from every reader, including an unrestricted admin.
  it('an archive sealed without any participation evidence exists but is withheld from every reader', async () => {
    const empty = await seedBoundaryFixture(db);
    await db('co_managed_participation_evidence').where({ tenant: empty.msp, relationship_id: empty.relationshipId }).delete();
    const emptyOperation = randomUUID();
    await closeCoManagedRelationship(db, empty.mspAdmin, { customerTenant: empty.customer, relationshipId: empty.relationshipId },
      { operationId: emptyOperation, expectedRevision: 1, reason: 'departure' }, finalizeCoManagedArchive);
    const sealed = await db('co_managed_archive_manifests').where({ tenant: empty.msp, operation_id: emptyOperation }).first();
    const manifest = typeof sealed.manifest === 'string' ? JSON.parse(sealed.manifest) : sealed.manifest;
    expect(manifest).toMatchObject({ evidence: [], files: [] });
    expect(await sees(empty.mspAdmin)).toEqual([]);
    await expect(getCoManagedArchiveHistory(db, empty.mspAdmin, emptyOperation)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
  });

  it('an actor without client:read is still refused', async () => {
    await expect(listCoManagedArchives(db, f.stranger)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
  });

  // Before this change co_management:read alone admitted an archive reader. Archive reads now share the live
  // management admission, which also requires client:read and ticket:read.
  it('an actor holding only co_management:read (no client:read or ticket:read) is refused list, history and file', async () => {
    const coManagementOnly = await actorFor(db, f.msp, [['co_management', 'read']]);
    await expect(listCoManagedArchives(db, coManagementOnly)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    await expect(getCoManagedArchiveHistory(db, coManagementOnly, operationId)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
    expect(await readCoManagedArchiveFile(db, coManagementOnly, archiveFileId)).toBeNull();
  });

  // The shared admission also denies when the owning tenant is suspended or is not a PSA tenant; the
  // unrestricted admin is refused in both states and regains access once the tenant is restored.
  it('a suspended or non-psa owner tenant refuses even the unrestricted reader', async () => {
    const original = await db('tenants').where({ tenant: f.msp }).first('product_code', 'suspended_at');
    const refused = async () => {
      await expect(listCoManagedArchives(db, f.mspAdmin)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
      await expect(getCoManagedArchiveHistory(db, f.mspAdmin, operationId)).rejects.toBeInstanceOf(CoManagedSharedWorkError);
      expect(await readCoManagedArchiveFile(db, f.mspAdmin, archiveFileId)).toBeNull();
    };
    try {
      await db('tenants').where({ tenant: f.msp }).update({ suspended_at: new Date() });
      await refused();
      await db('tenants').where({ tenant: f.msp }).update({ suspended_at: null, product_code: 'co_managed' });
      await refused();
    } finally {
      await db('tenants').where({ tenant: f.msp }).update(original);
    }
    expect(await sees(f.mspAdmin)).toHaveLength(1);
  });
});
