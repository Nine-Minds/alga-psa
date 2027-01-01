/** Registers the conversation-file readers a tenant export needs. Lazy, so the worker still boots
 * when a package cannot load; the export that needed it fails instead of omitting files. */
export async function registerConversationFileExport(): Promise<void> {
  await import('@alga-psa/co-managed/attachmentExport');
  await import('@alga-psa/conversations/files/exportSource');
}

/** A seat technician's read rules register with the first import, and the ticket queue export with the second. An export
 * that ran without the rules would hold too much, so it fails when they cannot load. */
export async function registerExportReadRules(): Promise<void> {
  await import('@alga-psa/co-managed/capability');
  const { registerRecordsExportType } = await import('@alga-psa/jobs/lib/migrations/recordsExport/registry');
  registerRecordsExportType((await import('@alga-psa/co-managed/ticketQueueExport')).coManagedTicketQueueExport);
}
