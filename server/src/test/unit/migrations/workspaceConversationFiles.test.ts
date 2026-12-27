import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONVERSATION_FILE_STORES, conversationFileExportSource, registerConversationFileExportSource,
  unregisterConversationFileExportSource, type ConversationFileStore, type ExportableConversationFile,
} from '@alga-psa/shared/lib/conversationFileExport';
import { readStatement } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { ACCEPTABLE_EXCLUSIONS } from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import { declareNamedConversationFilesLeftOut, exportWorkspaceFiles } from '@alga-psa/jobs/lib/migrations/workspaceFiles';
import { CO_MANAGED_EXPORT_PROFILE, tenantOwnerExportProfile } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const DECLARATION = 'not-carried:records:ticket_conversation_files';
const bytesOf = (path: string) => Buffer.from(`bytes of ${path}`);
const file = (attachmentId: string, overrides: Partial<ExportableConversationFile> = {}): ExportableConversationFile => ({
  attachmentId, commentId: 'comment-1', fileName: `${attachmentId}.txt`, mimeType: 'text/plain', size: bytesOf(attachmentId).length,
  contentHash: createHash('sha256').update(bytesOf(attachmentId)).digest('hex'), storagePath: attachmentId, projectTask: false,
  organizationPrivate: false, ...overrides,
});
const rows = () => ({ ticket_comments: [{ package_record_id: 'comment-comment-1', source_record_id: 'comment-1' }] }) as any;
const names = (carried: any) => (carried.attachments ?? []).map((row: any) => row.file_name);

/** A reader that records which objects it was asked to open. */
function source(...files: ExportableConversationFile[]) {
  return { list: vi.fn(async () => files), open: vi.fn(async ({ storagePath }) => Readable.from([bytesOf(storagePath)])) };
}

const stores = Object.keys(CONVERSATION_FILE_STORES) as ConversationFileStore[];
const registered = stores.map(store => [store, conversationFileExportSource(store)] as const);
let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(() => {
  stores.forEach(unregisterConversationFileExportSource);
  fixture = itilSqliteKnex();
  fixture.sqlite.exec('CREATE TABLE co_management_conversation_attachments (tenant text, attachment_id text);');
  fixture.sqlite.exec('CREATE TABLE conversation_files (tenant text, file_id text);');
});
afterEach(async () => {
  for (const [store, reader] of registered) {
    if (reader) registerConversationFileExportSource(store, reader);
    else unregisterConversationFileExportSource(store);
  }
  await fixture.close();
});
const holdFiles = (store: ConversationFileStore) =>
  fixture.sqlite.exec(`INSERT INTO ${CONVERSATION_FILE_STORES[store]} VALUES ('tenant-a', 'row');`);
const stage = async (tenant: string, profile = tenantOwnerExportProfile({ includeFiles: true })) => {
  const carried = rows();
  await (await exportWorkspaceFiles(fixture.db as any, tenant, carried, { profile })).dispose();
  return carried;
};

describe.each(stores)('a workspace holding %s files', (store) => {
  it('refuses to export without that reader, even when the other one is registered', async () => {
    holdFiles(store);
    for (const other of stores.filter(name => name !== store)) registerConversationFileExportSource(other, source());
    for (const profile of [undefined, CO_MANAGED_EXPORT_PROFILE]) {
      await expect(stage('tenant-a', profile)).rejects.toThrow('no reader for them is registered');
    }
    expect(names(await stage('tenant-b'))).toEqual([]);
  });
});

it('keeps one reader per name: a repeat replaces it, another name adds to the list', async () => {
  stores.forEach(holdFiles);
  const replaced = source(file('replaced'));
  const coManaged = source(file('co-managed-file'));
  const conversations = source(file('conversation-file'));
  registerConversationFileExportSource('co-managed', replaced);
  registerConversationFileExportSource('co-managed', coManaged);
  registerConversationFileExportSource('ticket-conversations', conversations);

  expect(names(await stage('tenant-a'))).toEqual(['co-managed-file.txt', 'conversation-file.txt']);
  expect(replaced.list).not.toHaveBeenCalled();
  // Each object is opened by the reader that listed it.
  expect(coManaged.open.mock.calls.map(([opened]) => opened.storagePath)).toEqual(['co-managed-file']);
  expect(conversations.open.mock.calls.map(([opened]) => opened.storagePath)).toEqual(['conversation-file']);
});

it('numbers exclusions across readers, so no id repeats', async () => {
  stores.forEach(holdFiles);
  const unlinked = (id: string) => file(id, { commentId: 'absent' });
  registerConversationFileExportSource('co-managed', source(file('private', { organizationPrivate: true }), unlinked('lost')));
  registerConversationFileExportSource('ticket-conversations', source(file('private-2', { organizationPrivate: true }), unlinked('lost-2')));

  const carried = await stage('tenant-a', CO_MANAGED_EXPORT_PROFILE);
  expect(carried.exclusions.map((row: any) => row.package_record_id)).toEqual([
    'private-conversation-file:0', 'unlinked-conversation-file:1', 'private-conversation-file:2', 'unlinked-conversation-file:3',
  ]);
});

it('carries every file for the owner and withholds private ones from the co-managed download', async () => {
  holdFiles('co-managed');
  registerConversationFileExportSource('co-managed', source(file('open'), file('private', { organizationPrivate: true })));
  expect(names(await stage('tenant-a'))).toEqual(['open.txt', 'private.txt']);
  const redacted = await stage('tenant-a', CO_MANAGED_EXPORT_PROFILE);
  expect(names(redacted)).toEqual(['open.txt']);
  expect(redacted.exclusions).toEqual([expect.objectContaining({ reason: 'msp_private' })]);
});

const named = (id: string) => file(id, { namedConversation: true, organizationPrivate: true,
  protectedContext: { conversationId: 'conversation-1', audience: 'shared_it', ticketId: 'ticket-1', messageId: 'message-1' } });

it('carries named-conversation files to the tenant owner only, apart from every record', async () => {
  holdFiles('co-managed');
  registerConversationFileExportSource('co-managed', source(file('open'), file('private', { organizationPrivate: true })));
  const before = await stage('tenant-a', CO_MANAGED_EXPORT_PROFILE);

  holdFiles('ticket-conversations');
  const conversations = source(named('secret-1'));
  registerConversationFileExportSource('ticket-conversations', conversations);

  expect(await stage('tenant-a', CO_MANAGED_EXPORT_PROFILE)).toEqual(before);
  expect(conversations.open).not.toHaveBeenCalled();
  const owner = await stage('tenant-a');
  expect(names(owner)).toEqual(['open.txt', 'private.txt']);
  expect(owner.protected_files).toEqual([expect.objectContaining({ package_record_id: 'protected-file:secret-1',
    file_id: 'secret-1', conversation_id: 'conversation-1', audience: 'shared_it', ticket_source_record_id: 'ticket-1',
    ticket_package_record_id: null, message_source_record_id: 'message-1', file_name: 'secret-1.txt',
    sha256: named('secret-1').contentHash, size: named('secret-1').size })]);
});

it('declares a named-conversation file it cannot read or place, and carries no row for it', async () => {
  holdFiles('ticket-conversations');
  registerConversationFileExportSource('ticket-conversations', source(
    named('secret-1'), file('secret-2', { namedConversation: true }),
  ));
  registerConversationFileExportSource('ticket-conversations', {
    ...source(), list: async () => [{ ...named('changed'), contentHash: 'f'.repeat(64) }, file('adrift', { namedConversation: true })],
  });
  const owner = await stage('tenant-a');
  expect(owner.protected_files ?? []).toEqual([]);
  expect(names(owner)).toEqual([]);
  expect(owner.exclusions.map((row: any) => row.package_record_id))
    .toEqual(['unreadable-conversation-file:0', 'unlinked-conversation-file:1']);
});

it('says that a records-only export leaves published named-conversation files behind', async () => {
  holdFiles('ticket-conversations');
  const conversations = source(named('secret-1'));
  registerConversationFileExportSource('ticket-conversations', conversations);
  const carried = rows();
  fixture.sqlite.exec('DROP TABLE conversation_files;');
  fixture.sqlite.exec(`CREATE TABLE conversation_files (tenant text, file_id text, status text, discarded_at text, purged_at text, publication_operation_id text);
    CREATE TABLE conversation_file_publications (tenant text, operation_id text, status text);
    INSERT INTO conversation_files VALUES ('tenant-a', 'secret-1', 'ready', NULL, NULL, 'op');`);
  const left = async () => {
    const records = { ...carried, exclusions: [] } as any;
    await declareNamedConversationFilesLeftOut(fixture.db as any, 'tenant-a', records);
    return records.exclusions;
  };
  // A staged upload is no part of any message yet.
  expect(await left()).toEqual([]);
  fixture.sqlite.exec(`INSERT INTO conversation_file_publications VALUES ('tenant-a', 'op', 'published');`);
  const exclusions = await left();
  expect(exclusions).toEqual([{ package_record_id: DECLARATION, reason: 'deferred',
    detail: 'Files in named ticket conversations: these records are not part of this export.' }]);
  expect(conversations.open).not.toHaveBeenCalled();
  // An import accepts this omission the way it accepts the conversations themselves.
  expect(ACCEPTABLE_EXCLUSIONS.has(DECLARATION)).toBe(true);
  expect(readStatement(exclusions[0])).toEqual({ code: 'RECORDS_NOT_CARRIED', entity: 'ticket_conversation_files' });
});
