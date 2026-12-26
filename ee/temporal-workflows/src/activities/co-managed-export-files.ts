/** Registers the conversation-file reader a tenant export needs. Lazy, so the worker still boots
 * when the package cannot load; the export that needed it fails instead of omitting files. */
export async function registerConversationFileExport(): Promise<void> {
  await import('@alga-psa/co-managed/attachmentExport');
}
