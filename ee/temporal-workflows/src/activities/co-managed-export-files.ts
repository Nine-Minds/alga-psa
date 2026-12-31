/** Registers the conversation-file readers a tenant export needs. Lazy, so the worker still boots
 * when a package cannot load; the export that needed it fails instead of omitting files. */
export async function registerConversationFileExport(): Promise<void> {
  await import('@alga-psa/co-managed/attachmentExport');
  await import('@alga-psa/conversations/files/exportSource');
}

/** A seat technician's read rules register with this import. An export that ran without them would hold too much, so
 * it fails when they cannot load. */
export async function registerExportReadRules(): Promise<void> {
  await import('@alga-psa/co-managed/capability');
}
