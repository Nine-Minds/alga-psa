import type { Knex } from 'knex';
import { globalSlot } from '@alga-psa/core/globalSlot';

/** A published conversation file as a workspace export sees it: metadata and a locator, no bytes. */
export interface ExportableConversationFile {
  attachmentId: string;
  commentId: string;
  fileName: string;
  mimeType: string;
  size: number;
  contentHash: string;
  storagePath: string;
  projectTask: boolean;
  /** True when the file sits in a thread private to one organization. */
  organizationPrivate: boolean;
}

/**
 * Reads the conversation files a workspace stores. The co-managed package owns
 * their table, locators and storage, and registers itself here when a host
 * loads `@alga-psa/co-managed/attachmentExport`, so the export never imports it.
 * Deliberately not gated on participation: a workspace that left co-management
 * still owns its files.
 */
export interface ConversationFileExportSource {
  list(db: Knex, tenant: string): Promise<ExportableConversationFile[]>;
  open(file: Pick<ExportableConversationFile, 'storagePath'>): Promise<NodeJS.ReadableStream>;
}

const slot = globalSlot('alga.shared.conversationFileExport', () => ({} as { source?: ConversationFileExportSource }));

/** Idempotent; the last registration wins. */
export function registerConversationFileExportSource(source: ConversationFileExportSource): void {
  slot().source = source;
}

export function conversationFileExportSource(): ConversationFileExportSource | undefined {
  return slot().source;
}
