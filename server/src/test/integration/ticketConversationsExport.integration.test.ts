/**
 * Workspace transfer (AMP) carries no named conversations, so nothing of one may be in the package:
 * a comment exported without its conversation would arrive in the ticket's main stream.
 *
 * The same ticket is exported before and after a named conversation is added to it. The package
 * must not change, which also shows that no dropped row leaves a dangling reference behind.
 *
 * Both conversation-file readers are registered. The named conversation holds a published file, which
 * the tenant owner's export declares and neither package carries.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { tenantDb } from '@alga-psa/db';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import { AmpExportService, type AmpExportResult } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import '@alga-psa/co-managed/attachmentExport';
import { listPublishedConversationFilesForExport, openConversationFileStream } from '@alga-psa/conversations/files/exportSource';
import { conversationFileExportSource } from '@alga-psa/shared/lib/conversationFileExport';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const objects = vi.hoisted(() => new Map<string, Buffer>());
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => ({
    getReadStream: async (path: string) => Readable.from([objects.get(path)!]),
  }) },
}));

const TABLES = ['tickets', 'ticket_comments', 'conversation_threads', 'conversation_files', 'ticket_reactions',
  'documents', 'document_links', 'document_text', 'files', 'attachments', 'exclusions'] as const;
type Package = Record<(typeof TABLES)[number], Record<string, unknown>[]>;
type ConversationFile = { file: string; path: string; name: string };
type Fixture = { comment: string; thread: string; document: string; file: string; reaction: string; coManagedFile: string };

let db: Knex;
let tenant: string;
let userId: string;
let ticketId: string;
let main: Fixture;
let named: Fixture;
let published: ConversationFile;
let unpublished: ConversationFile;
const before: Record<string, Package> = {};
const after: Record<string, Package> = {};
const t = (table: string) => tenantDb(db, tenant).table(table);

async function insertComment(text: string, conversationId: string | null): Promise<Fixture> {
  const fixture = { comment: randomUUID(), thread: randomUUID(), document: randomUUID(), file: randomUUID(), reaction: randomUUID(),
    coManagedFile: randomUUID() };
  await t('comment_threads').insert({ tenant, thread_id: fixture.thread, ticket_id: ticketId, root_comment_id: fixture.comment,
    conversation_id: conversationId, is_internal: false, created_by: userId });
  await t('comments').insert({ tenant, comment_id: fixture.comment, thread_id: fixture.thread, ticket_id: ticketId, user_id: userId,
    note: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]), markdown_content: text,
    author_type: 'internal', is_internal: false, is_resolution: false, publish_state: 'published' });
  const bytes = Buffer.from(`${text} file`);
  const storagePath = `${tenant}/${fixture.file}`;
  objects.set(storagePath, bytes);
  await t('external_files').insert({ tenant, file_id: fixture.file, file_name: fixture.file, original_name: `${text}.txt`,
    mime_type: 'text/plain', file_size: bytes.length, storage_path: storagePath, uploaded_by_id: userId });
  await t('documents').insert({ tenant, document_id: fixture.document, document_name: `${text}.txt`, user_id: userId,
    created_by: userId, file_id: fixture.file, content: `${text} body` });
  await t('document_associations').insert({ tenant, association_id: randomUUID(), document_id: fixture.document,
    entity_type: 'ticket', entity_id: ticketId });
  await t('ticket_comment_attachments').insert({ tenant, attachment_id: randomUUID(), ticket_id: ticketId, comment_id: fixture.comment,
    document_id: fixture.document, created_by: userId, state: 'attached', expires_at: new Date(Date.now() + 86_400_000) });
  await t('comment_reactions').insert({ tenant, reaction_id: fixture.reaction, comment_id: fixture.comment, user_id: userId, emoji: '👍' });
  const coManagedPath = `co-management/${tenant}/${fixture.coManagedFile}`;
  objects.set(coManagedPath, bytes);
  await t('co_management_conversation_attachments').insert({ tenant, attachment_id: fixture.coManagedFile, customer_tenant: tenant,
    relationship_id: randomUUID(), ticket_id: ticketId, thread_id: fixture.thread, comment_id: fixture.comment, actor_tenant: tenant, actor_user_id: userId,
    file_name: `${text}-shared.txt`, mime_type: 'text/plain', file_size: bytes.length, content_hash: createHash('sha256').update(bytes).digest('hex'),
    request_hash: 'a'.repeat(64), storage_path: coManagedPath, status: 'ready', ready_at: new Date() });
  return fixture;
}

/** A staged upload on the conversation, or with `commentId` the published copy on that message. */
async function insertConversationFile(conversationId: string, name: string, commentId?: string): Promise<ConversationFile> {
  const file = randomUUID();
  const operationId = randomUUID();
  const path = `conversations/${tenant}/${file}`;
  const bytes = Buffer.from(`${name} bytes`);
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  objects.set(path, bytes);
  const now = new Date();
  const owner = { owner_type: 'conversation', owner_id: conversationId, actor_user_id: userId };
  if (commentId) {
    await t('conversation_file_publications').insert({ tenant, operation_id: operationId, ...owner, request_hash: 'b'.repeat(64),
      status: 'published', prepared_at: now, published_at: now, last_activity_at: now, manifest: JSON.stringify([{ fileId: file }]) });
    await t('conversation_message_publications').insert({ tenant, operation_id: operationId, conversation_id: conversationId,
      owner_type: 'ticket', owner_id: ticketId, author_id: userId, comment_id: commentId, request_hash: 'a'.repeat(64), created_at: now });
  }
  await t('conversation_files').insert({ tenant, file_id: file, ...owner, file_name: `${name}.txt`, mime_type: 'text/plain',
    file_size: bytes.length, content_hash: contentHash, request_hash: 'c'.repeat(64), storage_path: path, status: 'ready', ready_at: now,
    publication_operation_id: commentId ? operationId : null });
  return { file, path, name };
}

function read(result: AmpExportResult): Package {
  const reader = new AmpSqliteReader(result.path);
  try {
    return Object.fromEntries(TABLES.map(table => [table, reader.allRows(table)])) as Package;
  } finally { reader.close(); }
}

/** Both routes out: the co-managed workspace export and the tenant owner's own. */
async function exportBoth(into: Record<string, Package>): Promise<void> {
  const service = new AmpExportService(db, tenant);
  const coManaged = await service.exportWorkspace();
  try { into.coManaged = read(coManaged); } finally { await coManaged.dispose(); }
  await service.withTenantOwnerSnapshot({ includeFiles: true }, async snapshot => {
    const owner = await service.writeAmpPackage(snapshot);
    try { into.tenantOwner = read(owner); } finally { await owner.dispose(); }
  });
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  tenant = await createTenant(db, `Transfer ${randomUUID().slice(0, 8)}`);
  const clientId = await createClient(db, tenant, 'Northwind');
  userId = await createUser(db, tenant, { email: `tech-${randomUUID()}@msp.example` });
  ticketId = randomUUID();
  await t('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: 'T-1', title: 'Printer offline', client_id: clientId, entered_by: userId });
  main = await insertComment('mainline', null);
  await exportBoth(before);

  const conversationId = randomUUID();
  await t('conversations').insert({ tenant, conversation_id: conversationId, owner_type: 'ticket', owner_id: ticketId,
    name: 'Vendor: case 4471', kind: 'internal', audience: 'organization_private', created_by: userId, creation_operation_id: randomUUID() });
  named = await insertComment('namedsecret', conversationId);
  published = await insertConversationFile(conversationId, 'namedsecretupload', named.comment);
  unpublished = await insertConversationFile(conversationId, 'namedsecretstaged');
  await exportBoth(after);
}, 600_000);

afterAll(async () => { await db?.destroy().catch(() => undefined); });

const ids = (rows: Record<string, unknown>[]) => rows.map(row => String(row.source_record_id));

describe.each(['coManaged', 'tenantOwner'])('%s export of a ticket with a named conversation', profile => {
  it('keeps the main-stream comment with its thread, attachment, document and reaction', () => {
    const pkg = after[profile];
    expect(ids(pkg.ticket_comments)).toEqual([main.comment]);
    expect(ids(pkg.conversation_threads)).toEqual([main.thread]);
    expect(pkg.conversation_files).toHaveLength(1);
    expect(pkg.ticket_reactions).toHaveLength(1);
    expect(ids(pkg.documents)).toEqual([main.document]);
    expect(pkg.files).toHaveLength(1);
    // The bytes that travel: the document's file and the co-managed file shared on the comment.
    expect(pkg.attachments.map(row => row.package_record_id).sort())
      .toEqual([`conversation-file:${main.coManagedFile}`, `file-content:${main.file}`]);
  });

  it('carries nothing of the named conversation', () => {
    const text = JSON.stringify(after[profile]);
    for (const value of ['namedsecret', ...Object.values(named), published.file, unpublished.file]) expect(text).not.toContain(value);
  });

  it('is otherwise the package it was before the conversation existed', () => {
    // The tenant owner's export says that named conversations and their files exist and are not in it.
    const declarations = ['not-carried:records:ticket_conversations', 'not-carried:records:ticket_conversation_files'];
    const compared = { ...after[profile], exclusions: after[profile].exclusions.filter(row => !declarations.includes(String(row.package_record_id))) };
    for (const table of TABLES) expect(compared[table], table).toEqual(before[profile][table]);
    expect(after[profile].exclusions.map(row => row.package_record_id).filter(id => declarations.includes(String(id))).sort())
      .toEqual(profile === 'tenantOwner' ? [...declarations].sort() : []);
  });
});

it('reads published conversation files only, and opens their stored bytes', async () => {
  expect(conversationFileExportSource('ticket-conversations'))
    .toEqual({ list: listPublishedConversationFilesForExport, open: openConversationFileStream });
  const files = await listPublishedConversationFilesForExport(db, tenant);
  expect(files).toEqual([expect.objectContaining({ attachmentId: published.file, commentId: named.comment,
    fileName: `${published.name}.txt`, storagePath: published.path, namedConversation: true, organizationPrivate: true })]);
  const chunks: Buffer[] = [];
  for await (const chunk of await openConversationFileStream(files[0])) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toBe(`${published.name} bytes`);
  expect(await listPublishedConversationFilesForExport(db, randomUUID())).toEqual([]);
});
