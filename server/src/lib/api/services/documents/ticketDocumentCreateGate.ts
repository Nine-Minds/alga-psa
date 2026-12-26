import type { Knex } from 'knex';
import { resolveTicketDocumentGrants } from '@alga-psa/documents/lib/ticketDocumentGrants';
import { hasApiContextPermission } from '../../middleware/apiContextPermission';
import { ForbiddenError } from '../../middleware/apiMiddleware';

/**
 * Refuse an API caller who may not create a ticket document. When the request acts
 * for a user through a principal, each permission must be held by both.
 */
export async function assertCanCreateTicketDocument(
  context: Parameters<typeof hasApiContextPermission>[0],
  knex: Knex | Knex.Transaction,
): Promise<void> {
  const { general, scoped } = await resolveTicketDocumentGrants(
    (checks) => Promise.all(checks.map(({ resource, action }) =>
      hasApiContextPermission(context, resource, action, knex))),
    'create',
  );
  if (!general && !scoped) {
    throw new ForbiddenError('Permission denied: Cannot create documents');
  }
}
