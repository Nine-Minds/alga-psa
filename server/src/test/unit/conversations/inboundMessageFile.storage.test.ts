import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Knex } from 'knex';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { attachInboundMessageFile } from '../../../../../packages/conversations/src/files/inboundMessageFile';
import type { ConversationFileUpload } from '../../../../../packages/conversations/src/files/transfer';
import type { ConversationFileStorage } from '../../../../../packages/conversations/src/files/types';

const harness = vi.hoisted(() => ({ provider: null as unknown }));

vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: { createProvider: async () => harness.provider },
}));
// The database state machine is covered elsewhere. Only the writer's storage call matters here.
vi.mock('../../../../../packages/conversations/src/files/transfer', () => ({
  transferConversationFile: async (...args: unknown[]) => {
    const [, , , upload, storage] = args as [unknown, unknown, unknown, ConversationFileUpload, ConversationFileStorage];
    await storage.upload(`conversation-files/${upload.fileId}`, upload.content, upload.mimeType);
  },
}));

const id = '11111111-1111-4111-8111-111111111111';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

let basePath: string | undefined;

afterEach(async () => {
  if (basePath) await fs.rm(basePath, { recursive: true, force: true });
});

describe('inbound message file storage', () => {
  it('stores a body image that the upload allowlist does not name', async () => {
    basePath = await fs.mkdtemp(path.join(os.tmpdir(), 'inbound-message-file-'));
    harness.provider = new LocalStorageProvider({
      type: 'local', basePath, maxFileSize: 1024, allowedMimeTypes: ['application/pdf'], retentionDays: 30,
    });
    // The first transaction reserves the file row.
    const db = { transaction: async () => ({ ready: false, mimeType: 'image/png' }) } as unknown as Knex;

    const result = await attachInboundMessageFile(db, { tenant: id, conversationId: id, operationId: id },
      { fileName: 'body.png', mimeType: 'image/png', content: png });

    expect(result.status).toBe('stored');
    const { fileId } = result as { fileId: string };
    await expect(fs.readFile(path.join(basePath, 'conversation-files', fileId))).resolves.toEqual(png);
  });
});
