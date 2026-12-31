/**
 * T007 (ticket conversations): tenant and ticket lifecycle of the conversation tables, against a
 * really migrated Postgres (FAILS when the database is unreachable). The fixtures seed
 * container, publication, attention, draft and conversation file rows directly.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { runWithTenant } from '@alga-psa/db';
import { tenantDeletionOrder, tenantExportOrder } from '@alga-psa/db/tenantTableManifest';
import { deleteTicketChildRecords } from '@alga-psa/tickets/lib/deleteTicketChildRecords';
import { recoverFileUploads, scheduleStoredObjectDeletion } from '@alga-psa/storage/fileUploadTransaction';
import { exportTenantData } from '../../../../ee/server/src/lib/tenant-management/tenant-export';

const exportHarness = vi.hoisted(() => ({ admin: undefined as unknown, uploads: [] as string[] }));
/** Stored object removal: what was removed, and whether the store is refusing. */
const store = vi.hoisted(() => ({ removed: [] as string[], down: false }));
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ({
    delete: async (path: string) => {
      if (store.down) throw new Error('storage unreachable');
      store.removed.push(path);
    },
  }) },
}));
vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }) },
}));
vi.mock('@temporalio/client', () => ({ Client: vi.fn(), Connection: vi.fn() }));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => exportHarness.admin }));
vi.mock('@alga-psa/db/admin.js', () => ({ getAdminConnection: async () => exportHarness.admin, refreshAdminConnection: async () => exportHarness.admin }));
vi.mock('@ee/lib/storage/s3-client', () => ({
  getBucket: () => 'test-bucket',
  putObject: async (_key: string, body: Buffer) => { exportHarness.uploads.push(body.toString('utf8')); },
}));

// The separately deployed worker, loaded as a runtime fixture. A literal module specifier here makes
// Nx build the EE worker as a CE server dependency (server -> temporal-workflows).
const { deleteTenantData, removeTenantConversationFileObjects } = await import(
  fileURLToPath(new URL('../../../../ee/temporal-workflows/src/activities/tenant-deletion-activities.ts', import.meta.url)));

/** One row of each conversation table, owned by the given conversation's tenant. */
const CONVERSATION_TABLES = [
  'conversations', 'conversation_message_publications', 'conversation_message_events', 'conversation_participants',
  'conversation_drafts', 'conversation_lineage', 'conversation_notification_deliveries', 'conversation_file_publications', 'conversation_files',
] as const;

const MIGRATIONS = [
  '20261224200000_create_conversations',
  '20261224200100_add_comment_thread_conversation',
  '20261224200200_validate_comment_thread_conversation',
  '20261224200300_add_comment_thread_conversation_index',
  '20261227060100_create_conversation_message_publications',
  '20261227070000_create_conversation_message_events',
  '20261227070100_create_conversation_participants',
  '20261228031800_create_conversation_drafts',
  '20261228040000_create_conversation_notification_deliveries',
  '20261228040100_index_conversation_notification_work',
  '20261229194500_create_conversation_lineage',
];
/** The file tables come from a migration of their own, outside MIGRATIONS. */
const MIGRATED_TABLES = CONVERSATION_TABLES.filter((table) => !table.startsWith('conversation_file'));

interface Conversation {
  tenant: string;
  conversation_id: string;
  owner_type: string;
  owner_id: string;
  name: string;
  kind: string;
  audience: string;
  created_by: string;
  creation_operation_id: string;
}

const conversation = (tenant: string, ownerId: string, overrides: Partial<Conversation> = {}): Conversation => ({
  tenant,
  conversation_id: randomUUID(),
  owner_type: 'ticket',
  owner_id: ownerId,
  name: 'Vendor: case 4471',
  kind: 'internal',
  audience: 'organization_private',
  created_by: randomUUID(),
  creation_operation_id: randomUUID(),
  ...overrides,
});

let appDb: Knex;
let db: Knex;
const tenants: string[] = [];

async function createTenant(): Promise<{ tenant: string; clientId: string }> {
  const tenant = randomUUID();
  const clientId = randomUUID();
  const columns = await db('tenants').columnInfo();
  const name = `Tenant ${tenant.slice(0, 8)}`;
  await db('tenants').insert({
    tenant,
    email: `${tenant}@example.com`,
    ...('company_name' in columns ? { company_name: name } : { client_name: name }),
  });
  await db('clients').insert({ tenant, client_id: clientId, client_name: name });
  tenants.push(tenant);
  return { tenant, clientId };
}

async function createTicket(tenant: string, clientId: string): Promise<string> {
  const ticketId = randomUUID();
  await db('tickets').insert({ tenant, ticket_id: ticketId, client_id: clientId, ticket_number: ticketId.slice(0, 12), title: 'T007' });
  return ticketId;
}

async function insertThread(tenant: string, ticketId: string, conversationId: string | null): Promise<string> {
  const threadId = randomUUID();
  const commentId = randomUUID();
  await db('comment_threads').insert({ tenant, thread_id: threadId, ticket_id: ticketId, root_comment_id: commentId, conversation_id: conversationId });
  await db('comments').insert({ tenant, comment_id: commentId, thread_id: threadId, ticket_id: ticketId, note: 'note', is_internal: true, is_resolution: false });
  return threadId;
}

async function seedConversation(row: Conversation): Promise<Conversation> {
  await db('conversations').insert(row);
  return row;
}

/** A published file and its receipt, as `publishConversationFilePublication` leaves them. */
async function seedFile(tenant: string, ownerId: string, operationId: string, ownerType = 'conversation') {
  const fileId = randomUUID();
  const actorId = randomUUID();
  const now = new Date();
  await db('conversation_file_publications').insert({
    tenant, operation_id: operationId, owner_type: ownerType, owner_id: ownerId, actor_user_id: actorId,
    request_hash: 'b'.repeat(64), status: 'published', prepared_at: now, published_at: now, last_activity_at: now,
    manifest: JSON.stringify([{ fileId }]),
  });
  await db('conversation_files').insert({
    tenant, file_id: fileId, owner_type: ownerType, owner_id: ownerId, actor_user_id: actorId, file_name: 'case.txt',
    mime_type: 'text/plain', file_size: 1, content_hash: 'c'.repeat(64), request_hash: 'd'.repeat(64),
    storage_path: `conversations/${tenant}/${fileId}`, status: 'ready', ready_at: now, publication_operation_id: operationId,
  });
  return { fileId, path: `conversations/${tenant}/${fileId}` };
}

const fileIds = async (tenant: string) => (await db('conversation_files').where({ tenant }).pluck('file_id')).sort();
const receiptIds = async (tenant: string) => (await db('conversation_file_publications').where({ tenant }).pluck('operation_id')).sort();

/** A ticket with a main-stream thread and a named conversation holding one thread. */
async function seedTicket(tenant: string, clientId: string) {
  const ticketId = await createTicket(tenant, clientId);
  const named = await seedConversation(conversation(tenant, ticketId));
  const mainThread = await insertThread(tenant, ticketId, null);
  const namedThread = await insertThread(tenant, ticketId, named.conversation_id);
  const operationId = randomUUID();
  const { root_comment_id } = await db('comment_threads').where({ tenant, thread_id: namedThread }).first('root_comment_id');
  await db('conversation_message_publications').insert({
    tenant, operation_id: operationId, conversation_id: named.conversation_id, owner_type: 'ticket', owner_id: ticketId,
    author_id: named.created_by, comment_id: root_comment_id, thread_id: namedThread, request_hash: 'a'.repeat(64),
    created_at: new Date(),
  });
  const file = await seedFile(tenant, named.conversation_id, operationId);
  const owned = { tenant, conversation_id: named.conversation_id, owner_type: 'ticket', owner_id: ticketId, created_at: new Date() };
  await db('conversation_message_events').insert({ ...owned, position: 1, comment_id: root_comment_id, origin: 'internal_post' });
  await db('conversation_notification_deliveries').insert({
    tenant, comment_id: root_comment_id, user_id: named.created_by, delivery_kind: 'email', state: 'sent', updated_at: new Date(),
  });
  await db('conversation_participants').insert({ ...owned, user_id: named.created_by, updated_at: new Date() });
  const now = new Date();
  await db('conversation_drafts').insert([named.conversation_id, null].map((conversationId) => ({
    tenant, draft_id: randomUUID(), owner_type: 'ticket', owner_id: ticketId, conversation_id: conversationId,
    author_id: named.created_by, revision: 1, content: 'Private draft', created_at: now, updated_at: now,
  })));
  const main = await db('comment_threads').where({ tenant, thread_id: mainThread }).first('root_comment_id');
  await db('conversation_lineage').insert({
    tenant, ticket_id: ticketId, destination_comment_id: root_comment_id, destination_conversation_id: named.conversation_id,
    source_comment_id: main.root_comment_id, source_conversation_id: null, source_revision: now,
    source_content_hash: 'e'.repeat(64), file_operation_id: operationId, created_at: now,
  });
  return { tenant, ticketId, conversationId: named.conversation_id, mainThread, namedThread, operationId, commentId: root_comment_id, file };
}

const conversationIds = async (tenant: string) =>
  (await db('conversations').where({ tenant }).pluck('conversation_id')).sort();
const threadIds = async (tenant: string) =>
  (await db('comment_threads').where({ tenant }).pluck('thread_id')).sort();

/** Deletes the tenant table by table in manifest order, failing on the first error. */
async function deleteTenantInManifestOrder(tenant: string): Promise<void> {
  const { rows } = await db.raw(`SELECT c.table_name, c.column_name FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name IN ('tenant', 'tenant_id')`);
  const tenantColumns = new Map<string, string>(rows.map((row: { table_name: string; column_name: string }) => [row.table_name, row.column_name]));
  for (const table of [...tenantDeletionOrder(), 'tenants']) {
    const column = tenantColumns.get(table);
    if (column) await db(table).where(column, tenant).delete();
  }
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  appDb = await createTestDbConnection({ runSeeds: false });
  db = knexFactory({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER_ADMIN,
      password: process.env.DB_PASSWORD_ADMIN,
      database: process.env.DB_NAME_SERVER,
    },
    pool: { min: 0, max: 4 },
  });
  exportHarness.admin = db;
}, 600000);

afterAll(async () => {
  if (db) {
    for (const tenant of tenants) await deleteTenantInManifestOrder(tenant);
    await db.destroy();
  }
  await appDb?.destroy();
});

describe('conversation tables across tenant and ticket lifecycle', () => {
  it('ticket deletion removes that ticket\'s conversations and named threads only', async () => {
    const mine = await createTenant();
    const other = await createTenant();
    const doomed = await seedTicket(mine.tenant, mine.clientId);
    const survivor = await seedTicket(mine.tenant, mine.clientId);
    const neighbour = await seedTicket(other.tenant, other.clientId);
    // Same owner id, different kind of owner.
    const otherOwnerType = await seedConversation(conversation(mine.tenant, doomed.ticketId, { owner_type: 'opportunity' }));
    // Same ticket id in another tenant.
    const sameIdElsewhere = await seedConversation(conversation(other.tenant, doomed.ticketId));
    // Same owner id as the doomed conversation's files, different kind of owner.
    const otherOwnerFileOperation = randomUUID();
    const otherOwnerFile = await seedFile(mine.tenant, doomed.conversationId, otherOwnerFileOperation, 'widget');
    store.removed.length = 0;
    let removeStoredFiles!: (knex: Knex) => Promise<void>;

    // Both real callers run inside a tenant context; tag cleanup resolves it from there.
    await runWithTenant(mine.tenant, () => db.transaction(async (trx) => {
      removeStoredFiles = await deleteTicketChildRecords(trx, doomed.ticketId, mine.tenant, { ticket_number: 'T007' });
      // Named threads are gone before the ticket row; the main stream is left to the ticket's cascade.
      expect(await trx('comment_threads').where({ tenant: mine.tenant, ticket_id: doomed.ticketId }).pluck('thread_id'))
        .toEqual([doomed.mainThread]);
      await trx('tickets').where({ tenant: mine.tenant, ticket_id: doomed.ticketId }).delete();
    }));
    // Stored bytes go only when the caller says the delete committed.
    expect(store.removed).toEqual([]);
    await removeStoredFiles(db);
    expect(store.removed).toEqual([doomed.file.path]);
    expect(await db('file_upload_sessions').where({ tenant: mine.tenant })).toEqual([]);

    expect(await fileIds(mine.tenant)).toEqual([survivor.file.fileId, otherOwnerFile.fileId].sort());
    expect(await receiptIds(mine.tenant)).toEqual([survivor.operationId, otherOwnerFileOperation].sort());
    expect(await fileIds(other.tenant)).toEqual([neighbour.file.fileId]);
    expect(await receiptIds(other.tenant)).toEqual([neighbour.operationId]);

    expect(await db('conversation_message_publications').where({ tenant: mine.tenant }).pluck('operation_id')).toEqual([survivor.operationId]);
    expect(await db('conversation_message_publications').where({ tenant: other.tenant }).pluck('operation_id')).toEqual([neighbour.operationId]);
    for (const table of ['conversation_message_events', 'conversation_participants']) {
      expect(await db(table).where({ tenant: mine.tenant }).pluck('conversation_id')).toEqual([survivor.conversationId]);
      expect(await db(table).where({ tenant: other.tenant }).pluck('conversation_id')).toEqual([neighbour.conversationId]);
    }
    expect(await db('conversation_notification_deliveries').where({ tenant: mine.tenant }).pluck('comment_id')).toEqual([survivor.commentId]);
    expect(await db('conversation_notification_deliveries').where({ tenant: other.tenant }).pluck('comment_id')).toEqual([neighbour.commentId]);
    expect(await db('conversation_drafts').where({ tenant: mine.tenant }).pluck('owner_id'))
      .toEqual([survivor.ticketId, survivor.ticketId]);
    expect(await db('conversation_drafts').where({ tenant: other.tenant }).pluck('owner_id'))
      .toEqual([neighbour.ticketId, neighbour.ticketId]);
    expect(await conversationIds(mine.tenant)).toEqual([survivor.conversationId, otherOwnerType.conversation_id].sort());
    expect(await threadIds(mine.tenant)).toEqual([survivor.mainThread, survivor.namedThread].sort());
    expect(await conversationIds(other.tenant)).toEqual([neighbour.conversationId, sameIdElsewhere.conversation_id].sort());
    expect(await threadIds(other.tenant)).toEqual([neighbour.mainThread, neighbour.namedThread].sort());
  });

  it('keeps a durable record of an object the store would not remove, and removes it on a later run', async () => {
    const mine = await createTenant();
    const seeded = await seedTicket(mine.tenant, mine.clientId);
    store.removed.length = 0;
    store.down = true;
    try {
      const removeStoredFiles = await runWithTenant(mine.tenant, () => db.transaction(async (trx) => {
        const remove = await deleteTicketChildRecords(trx, seeded.ticketId, mine.tenant, { ticket_number: 'T007' });
        await trx('tickets').where({ tenant: mine.tenant, ticket_id: seeded.ticketId }).delete();
        return remove;
      }));
      await removeStoredFiles(db);
    } finally {
      store.down = false;
    }

    expect(store.removed).toEqual([]);
    expect(await fileIds(mine.tenant)).toEqual([]);
    const recorded = () => db('file_upload_session_files').where({ tenant: mine.tenant }).pluck('storage_path');
    expect(await recorded()).toEqual([seeded.file.path]);
    expect(await db('file_upload_sessions').where({ tenant: mine.tenant }).first())
      .toMatchObject({ attempts: 1, last_error: 'storage unreachable' });

    // The maintenance job's next run, once the retry delay has passed.
    await db('file_upload_sessions').where({ tenant: mine.tenant }).update({ expires_at: new Date(Date.now() - 1000) });
    await recoverFileUploads(db, mine.tenant);
    expect(store.removed).toEqual([seeded.file.path]);
    expect(await recorded()).toEqual([]);
  });

  it('tenant deletion removes stored objects before the rows, and a retry finishes after a storage failure', async () => {
    const mine = await createTenant();
    const other = await createTenant();
    const seeded = await seedTicket(mine.tenant, mine.clientId);
    const neighbour = await seedTicket(other.tenant, other.clientId);
    // An object a ticket delete has not removed yet; its record is deleted with the tenant.
    const orphanId = randomUUID();
    const orphanPath = `conversations/${mine.tenant}/${orphanId}`;
    await db.transaction((trx) => scheduleStoredObjectDeletion(trx, mine.tenant, [{ fileId: orphanId, storagePath: orphanPath }]));

    store.removed.length = 0;
    store.down = true;
    // The provider is mocked above; the worker still has to say which storage it was given.
    vi.stubEnv('STORAGE_DEFAULT_PROVIDER', 'local');
    try {
      await expect(deleteTenantData(mine.tenant, randomUUID())).rejects.toThrow('could not be removed');
      await expect(removeTenantConversationFileObjects(mine.tenant)).rejects.toThrow('could not be removed');
    } finally {
      store.down = false;
    }
    // Nothing was removed, so every object is still recorded.
    expect(await db('tenants').where({ tenant: mine.tenant })).toHaveLength(1);
    expect(await fileIds(mine.tenant)).toEqual([seeded.file.fileId]);
    expect(await db('file_upload_session_files').where({ tenant: mine.tenant }).pluck('storage_path')).toEqual([orphanPath]);

    await expect(removeTenantConversationFileObjects(mine.tenant)).resolves.toEqual({ removed: 2 });
    expect([...store.removed].sort()).toEqual([orphanPath, seeded.file.path].sort());
    const result = await deleteTenantData(mine.tenant, randomUUID());

    expect(result, JSON.stringify(result)).toMatchObject({ success: true });
    for (const table of ['tenants', 'conversation_files', 'conversation_file_publications', 'conversation_lineage', 'file_upload_sessions']) {
      expect(await db(table).where({ tenant: mine.tenant }), table).toEqual([]);
    }
    expect(store.removed).not.toContain(neighbour.file.path);
    expect(await fileIds(other.tenant)).toEqual([neighbour.file.fileId]);
    vi.unstubAllEnvs();
  });

  describe('on a worker without the server\'s storage configuration', () => {
    beforeEach(() => {
      vi.stubEnv('STORAGE_DEFAULT_PROVIDER', '');
      vi.stubEnv('STORAGE_LOCAL_BASE_PATH', '');
      store.removed.length = 0;
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    it('refuses to delete a tenant with stored objects, and removes and records nothing', async () => {
      const mine = await createTenant();
      const seeded = await seedTicket(mine.tenant, mine.clientId);
      const orphanId = randomUUID();
      const orphanPath = `conversations/${mine.tenant}/${orphanId}`;
      await db.transaction((trx) => scheduleStoredObjectDeletion(trx, mine.tenant, [{ fileId: orphanId, storagePath: orphanPath }]));

      await expect(removeTenantConversationFileObjects(mine.tenant)).rejects.toThrow('the same STORAGE_* values as the server');
      await expect(deleteTenantData(mine.tenant, randomUUID())).rejects.toThrow('the same STORAGE_* values as the server');

      // A missing object would have been a success, so no call is the only safe outcome.
      expect(store.removed).toEqual([]);
      expect(await db('tenants').where({ tenant: mine.tenant })).toHaveLength(1);
      expect(await db('conversation_files').where({ tenant: mine.tenant }).select('file_id', 'discarded_at', 'purged_at'))
        .toEqual([{ file_id: seeded.file.fileId, discarded_at: null, purged_at: null }]);
      expect(await db('file_upload_session_files').where({ tenant: mine.tenant }).pluck('storage_path')).toEqual([orphanPath]);
    });

    it('still deletes a tenant that has no conversation file objects', async () => {
      const mine = await createTenant();
      await createTicket(mine.tenant, mine.clientId);

      const result = await deleteTenantData(mine.tenant, randomUUID());

      expect(result, JSON.stringify(result)).toMatchObject({ success: true });
      expect(await db('tenants').where({ tenant: mine.tenant })).toEqual([]);
    });
  });

  it('tenant export includes its own conversation rows and nobody else\'s', async () => {
    const mine = await createTenant();
    const other = await createTenant();
    const seeded = await seedTicket(mine.tenant, mine.clientId);
    await seedTicket(other.tenant, other.clientId);
    exportHarness.uploads.length = 0;

    const result = await exportTenantData({ tenantId: mine.tenant, requestedBy: 'T007' });

    expect(result.error).toBeUndefined();
    const exported = JSON.parse(exportHarness.uploads[0]);
    for (const table of CONVERSATION_TABLES) {
      expect(tenantExportOrder().indexOf(table)).toBeGreaterThan(tenantExportOrder().indexOf('tickets'));
      expect(exported.tables[table].map((row: { tenant: string }) => row.tenant))
        .toEqual(Array(table === 'conversation_drafts' ? 2 : 1).fill(mine.tenant));
    }
    expect(exported.tables.conversation_drafts.map((draft: { conversation_id: string | null }) => draft.conversation_id))
      .toEqual(expect.arrayContaining([null, seeded.conversationId]));
    expect(exported.tables.conversation_lineage[0]).toMatchObject({
      ticket_id: seeded.ticketId, destination_comment_id: seeded.commentId,
      destination_conversation_id: seeded.conversationId, source_conversation_id: null,
      source_content_hash: 'e'.repeat(64),
    });
    expect(exported.tables.conversations[0].conversation_id).toBe(seeded.conversationId);
    expect(exported.tables.conversation_message_publications[0].operation_id).toBe(seeded.operationId);
    expect(exported.tables.conversation_file_publications[0].operation_id).toBe(seeded.operationId);
    expect(exported.tables.conversation_files[0].file_id).toBe(seeded.file.fileId);
  });

  it('tenant deletion in manifest order removes them and leaves a neighbour intact', async () => {
    const doomed = await createTenant();
    const neighbour = await createTenant();
    await seedTicket(doomed.tenant, doomed.clientId);
    const kept = await seedTicket(neighbour.tenant, neighbour.clientId);

    await deleteTenantInManifestOrder(doomed.tenant);

    for (const table of CONVERSATION_TABLES) {
      expect(await db(table).where({ tenant: doomed.tenant })).toEqual([]);
      expect(await db(table).where({ tenant: neighbour.tenant })).toHaveLength(table === 'conversation_drafts' ? 2 : 1);
    }
    expect(await db('tenants').where({ tenant: doomed.tenant })).toEqual([]);
    expect(await threadIds(neighbour.tenant)).toEqual([kept.mainThread, kept.namedThread].sort());

    // The workflow runs its own literal list; it must order these the same way.
    const literal = readFileSync(path.resolve(__dirname, '../../../../ee/temporal-workflows/src/activities/tenant-deletion-activities.ts'), 'utf8');
    const conversations = literal.indexOf("'conversations',");
    for (const table of ['conversation_message_publications', 'conversation_message_events', 'conversation_participants', 'conversation_drafts']) {
      const at = literal.indexOf(`'${table}',`);
      expect(at).toBeGreaterThan(literal.indexOf("'comment_threads',"));
      expect(at).toBeLessThan(conversations);
    }
    expect(literal.indexOf("'conversation_files',")).toBeGreaterThan(-1);
    expect(literal.indexOf("'conversation_files',")).toBeLessThan(literal.indexOf("'conversation_file_publications',"));
  });
});

describe('conversation schema rules', () => {
  let tenant: string;
  let ticketId: string;
  let otherTicketId: string;
  let row: Conversation;

  beforeAll(async () => {
    const created = await createTenant();
    tenant = created.tenant;
    ticketId = await createTicket(tenant, created.clientId);
    otherTicketId = await createTicket(tenant, created.clientId);
    row = await seedConversation(conversation(tenant, ticketId));
  });

  it('pins a named thread to its conversation\'s ticket', async () => {
    await expect(insertThread(tenant, otherTicketId, row.conversation_id)).rejects.toThrow(/comment_threads_conversation_fk/);
    await expect(insertThread(tenant, ticketId, randomUUID())).rejects.toThrow(/comment_threads_conversation_fk/);
  });

  it('pins the draft to the named conversation owner and allows only one NULL destination', async () => {
    const now = new Date();
    const draft = {
      tenant, owner_type: 'ticket', owner_id: ticketId, author_id: randomUUID(), conversation_id: row.conversation_id,
      revision: 1, content: 'Draft', created_at: now, updated_at: now,
    };
    const insertDraft = (fields: Partial<typeof draft>) =>
      db('conversation_drafts').insert({ ...draft, ...fields, draft_id: randomUUID() });
    await expect(insertDraft({ owner_type: 'opportunity' })).rejects.toThrow(/conversation_drafts_conversation_fk/);
    await expect(insertDraft({ owner_id: otherTicketId })).rejects.toThrow(/conversation_drafts_conversation_fk/);
    await insertDraft({});
    await expect(insertDraft({})).rejects.toThrow(/conversation_drafts_destination_unique/);
    const insertMain = () => db('conversation_drafts').insert({ ...draft, conversation_id: null, draft_id: randomUUID() });
    await insertMain();
    await expect(insertMain()).rejects.toThrow(/conversation_drafts_destination_unique/);
  });

  it('keeps project-task threads out of conversations', async () => {
    await expect(db('comment_threads').insert({
      tenant, project_task_id: randomUUID(), root_comment_id: randomUUID(), conversation_id: row.conversation_id,
    })).rejects.toThrow(/comment_threads_conversation_ticket_check/);
  });

  it('accepts a main-stream thread and refuses to remove a conversation that still has threads', async () => {
    await insertThread(tenant, otherTicketId, null);
    await insertThread(tenant, ticketId, row.conversation_id);
    await expect(db('conversations').where({ tenant, conversation_id: row.conversation_id }).delete())
      .rejects.toThrow(/comment_threads_conversation_fk/);
  });

  it.each([
    ['an empty name', { name: '' }, 'conversations_name_check'],
    ['a 161-character name', { name: 'x'.repeat(161) }, 'conversations_name_check'],
    ['the requester audience', { audience: 'requester' }, 'conversations_audience_check'],
    ['a malformed owner type', { owner_type: 'Ticket' }, 'conversations_owner_type_check'],
    ['a malformed kind', { kind: 'E mail' }, 'conversations_kind_check'],
    ['an unknown status', { status: 'closed' }, 'conversations_status_check'],
  ])('rejects %s', async (_label, overrides, constraint) => {
    await expect(db('conversations').insert({ ...conversation(tenant, ticketId), ...overrides })).rejects.toThrow(constraint);
  });

  it('accepts a kind no edition has registered, and a 160-character name', async () => {
    await db('conversations').insert(conversation(tenant, ticketId, { kind: 'email', name: 'x'.repeat(160), audience: 'shared_it' }));
  });

  it('allows one conversation per id and per creation operation', async () => {
    await expect(db('conversations').insert(conversation(tenant, ticketId, { conversation_id: row.conversation_id })))
      .rejects.toThrow(/duplicate key/);
    await expect(db('conversations').insert(conversation(tenant, ticketId, { creation_operation_id: row.creation_operation_id })))
      .rejects.toThrow(/conversations_creation_operation_unique/);
  });

  it('ends with both thread constraints validated and the partial index valid', async () => {
    const { rows } = await db.raw(`SELECT conname, convalidated FROM pg_constraint
      WHERE conrelid = 'comment_threads'::regclass AND conname LIKE 'comment_threads_conversation%' ORDER BY conname`);
    expect(rows).toEqual([
      { conname: 'comment_threads_conversation_fk', convalidated: true },
      { conname: 'comment_threads_conversation_ticket_check', convalidated: true },
    ]);
    const index = await db.raw(`SELECT indisvalid, pg_get_indexdef(indexrelid) AS definition FROM pg_index
      WHERE indexrelid = to_regclass('comment_threads_conversation_idx')`);
    expect(index.rows[0].indisvalid).toBe(true);
    expect(index.rows[0].definition).toContain('WHERE (conversation_id IS NOT NULL)');
  });
});

describe('conversation migrations', () => {
  const load = () => MIGRATIONS.map((name) => createRequire(__filename)(path.resolve(__dirname, '../../../migrations', `${name}.cjs`)));

  it('re-run cleanly, refuse to discard rows, and reverse once the rows are gone', async () => {
    const migrations = load();
    const [create, column, , , receipts, eventsTable, participantsTable, drafts, notificationDeliveries, , lineage] = migrations;
    const up = async () => { for (const migration of migrations) await migration.up(db); };
    await up();

    const { tenant, clientId } = await createTenant();
    await seedTicket(tenant, clientId);
    await expect(column.down(db)).rejects.toThrow('Cannot discard retained comment thread conversation membership');
    await expect(create.down(db)).rejects.toThrow('Cannot discard retained conversations rows');
    await expect(lineage.down(db)).rejects.toThrow('Cannot discard retained conversation lineage');
    await expect(drafts.down(db)).rejects.toThrow('Cannot discard retained conversation_drafts rows');
    await expect(receipts.down(db)).rejects.toThrow('Cannot discard retained conversation_message_publications rows');
    await expect(eventsTable.down(db)).rejects.toThrow('Cannot discard retained conversation_message_events rows');
    await expect(participantsTable.down(db)).rejects.toThrow('Cannot discard retained conversation_participants rows');
    await expect(notificationDeliveries.down(db)).rejects.toThrow('Cannot discard retained conversation notification work');

    for (const id of tenants) await deleteTenantInManifestOrder(id);
    for (const migration of [...migrations].reverse()) await migration.down(db);
    for (const table of MIGRATED_TABLES) expect(await db.schema.hasTable(table)).toBe(false);
    expect(await db.schema.hasColumn('comment_threads', 'conversation_id')).toBe(false);
    await up();
    for (const table of MIGRATED_TABLES) expect(await db.schema.hasTable(table)).toBe(true);
    expect(await db.schema.hasColumn('comment_threads', 'conversation_id')).toBe(true);
  }, 120000);
});
