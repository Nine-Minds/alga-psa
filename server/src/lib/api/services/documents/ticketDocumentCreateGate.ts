import type { Knex } from 'knex';
import { resolveTicketDocumentGrants } from '@alga-psa/documents/lib/ticketDocumentGrants';
import { hasApiContextPermission } from '../../middleware/apiContextPermission';
import { ForbiddenError } from '../../middleware/apiMiddleware';

/**
 * Resolve general (`document:create`) and ticket-scoped (`ticket_attachment:create` + `ticket:update`)
 * document-creation grants for an API context. When the request acts for a user through a principal,
 * each permission must be held by both identities.
 */
export async function resolveApiTicketDocumentCreateGrants(
  context: Parameters<typeof hasApiContextPermission>[0],
  knex: Knex | Knex.Transaction,
): Promise<{ general: boolean; scoped: boolean }> {
  return resolveTicketDocumentGrants(
    (checks) => Promise.all(checks.map(({ resource, action }) =>
      hasApiContextPermission(context, resource, action, knex))),
    'create',
  );
}

/**
 * Refuse an API caller who may not create a ticket document. When the request acts
 * for a user through a principal, each permission must be held by both.
 */
export async function assertCanCreateTicketDocument(
  context: Parameters<typeof hasApiContextPermission>[0],
  knex: Knex | Knex.Transaction,
): Promise<void> {
  const { general, scoped } = await resolveApiTicketDocumentCreateGrants(context, knex);
  if (!general && !scoped) {
    throw new ForbiddenError('Permission denied: Cannot create documents');
  }
}
