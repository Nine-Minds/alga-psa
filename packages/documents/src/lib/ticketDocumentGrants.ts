/**
 * The rule for who may read or create a ticket's documents, independent of how a
 * permission is resolved: session callers and API callers (which may act through
 * a principal) each supply their own resolver.
 *
 * Keep this module free of auth and database imports.
 */
export type DocumentPermissionCheck = { resource: string; action: string };

/** Answers each check in order. */
export type DocumentPermissionResolver = (checks: DocumentPermissionCheck[]) => Promise<boolean[]>;

/**
 * `general` is the tenant-wide document grant. `scoped` is the ticket-only grant:
 * `ticket_attachment` together with the matching ticket permission.
 */
export async function resolveTicketDocumentGrants(
  resolve: DocumentPermissionResolver,
  action: 'read' | 'create',
): Promise<{ general: boolean; scoped: boolean }> {
  const [general, attachment, ticket] = await resolve([
    { resource: 'document', action },
    { resource: 'ticket_attachment', action },
    { resource: 'ticket', action: action === 'read' ? 'read' : 'update' },
  ]);
  return { general, scoped: attachment && ticket };
}
