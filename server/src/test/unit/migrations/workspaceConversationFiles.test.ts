import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { conversationFileExportSource, registerConversationFileExportSource } from '@alga-psa/shared/lib/conversationFileExport';
import { exportWorkspaceFiles } from '@alga-psa/jobs/lib/migrations/workspaceFiles';
import { CO_MANAGED_EXPORT_PROFILE, tenantOwnerExportProfile } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

const bytes = Buffer.from('conversation bytes');
const file = (attachmentId: string, organizationPrivate: boolean) => ({
  attachmentId, commentId: 'comment-1', fileName: `${attachmentId}.txt`, mimeType: 'text/plain', size: bytes.length,
  contentHash: createHash('sha256').update(bytes).digest('hex'), storagePath: attachmentId, projectTask: false, organizationPrivate,
});
const rows = () => ({ ticket_comments: [{ package_record_id: 'comment-comment-1', source_record_id: 'comment-1' }] }) as any;
const names = (carried: any) => (carried.attachments ?? []).map((row: any) => row.file_name);

let fixture: ReturnType<typeof itilSqliteKnex>;
const registered = conversationFileExportSource();
beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec('CREATE TABLE co_management_conversation_attachments (tenant text, attachment_id text);');
});
afterEach(async () => {
  registerConversationFileExportSource(registered as any);
  await fixture.close();
});
const stage = async (tenant: string, profile = tenantOwnerExportProfile({ includeFiles: true })) => {
  const carried = rows();
  await (await exportWorkspaceFiles(fixture.db as any, tenant, carried, { profile })).dispose();
  return carried;
};

it('refuses an export whose conversation files have no registered reader, and needs none without files', async () => {
  registerConversationFileExportSource(undefined as any);
  fixture.sqlite.exec("INSERT INTO co_management_conversation_attachments VALUES ('tenant-a', 'open');");
  await expect(stage('tenant-a')).rejects.toThrow('no reader for them is registered');
  expect(names(await stage('tenant-b'))).toEqual([]);
});

it('carries every file for the owner and withholds private ones from the co-managed download', async () => {
  registerConversationFileExportSource({
    list: async () => [file('open', false), file('private', true)],
    open: async () => Readable.from([bytes]),
  });
  fixture.sqlite.exec("INSERT INTO co_management_conversation_attachments VALUES ('tenant-a', 'open');");
  expect(names(await stage('tenant-a'))).toEqual(['open.txt', 'private.txt']);
  const redacted = await stage('tenant-a', CO_MANAGED_EXPORT_PROFILE);
  expect(names(redacted)).toEqual(['open.txt']);
  expect(redacted.exclusions).toEqual([expect.objectContaining({ reason: 'msp_private' })]);
});
