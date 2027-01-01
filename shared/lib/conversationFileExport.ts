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
  /**
   * The file belongs to a named conversation, which no workspace package carries. The export never
   * links such a file to a record: only the tenant owner's package takes it, as a protected file.
   */
  namedConversation?: boolean;
  /** Where a named-conversation file came from. Absent when its conversation cannot be found. */
  protectedContext?: {
    conversationId: string;
    audience: 'organization_private' | 'shared_it';
    ticketId: string;
    messageId: string | null;
  };
}

/**
 * Every store of conversation files, by the name its reader registers under, with the table that
 * says whether a workspace holds any. A workspace with rows in a store whose reader is not
 * registered fails its export. Order is the order the export reads them in.
 */
export const CONVERSATION_FILE_STORES = {
  'co-managed': 'co_management_conversation_attachments',
  'ticket-conversations': 'conversation_files',
} as const;
export type ConversationFileStore = keyof typeof CONVERSATION_FILE_STORES;

/**
 * Reads the conversation files of one store. The package that owns the table, locators and storage
 * registers itself here when a host loads its export module, so the export never imports it:
 * `@alga-psa/co-managed/attachmentExport` and `@alga-psa/conversations/files/exportSource`.
 * Deliberately not gated on participation: a workspace that left co-management, or has
 * conversations switched off, still owns its files.
 */
export interface ConversationFileExportSource {
  list(db: Knex, tenant: string): Promise<ExportableConversationFile[]>;
  /** Only for files this source listed: stores locate their objects differently. */
  open(file: Pick<ExportableConversationFile, 'storagePath'>): Promise<NodeJS.ReadableStream>;
}

const slot = globalSlot('alga.shared.conversationFileExportSources', () => new Map<ConversationFileStore, ConversationFileExportSource>());

/** Idempotent; the last registration under a name wins. */
export function registerConversationFileExportSource(name: ConversationFileStore, source: ConversationFileExportSource): void {
  slot().set(name, source);
}

export function unregisterConversationFileExportSource(name: ConversationFileStore): void {
  slot().delete(name);
}

export function conversationFileExportSource(name: ConversationFileStore): ConversationFileExportSource | undefined {
  return slot().get(name);
}
