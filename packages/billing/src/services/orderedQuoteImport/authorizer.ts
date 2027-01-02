import { createQuoteActionAuthorizer } from '@alga-psa/authorization/quoteActionAuthorization';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasPermission as userHasPermission } from '@alga-psa/auth/rbac';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import {
  authorizeTicketRecordAccess, authorizeTicketRecordCandidate, authorizeTicketRecordMutation,
  TicketDestinationOwnershipError, TicketRecordAccessDeniedError, TicketRecordNotFoundError,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import type { Knex } from 'knex';
import { OrderedQuoteImportError, type OrderedQuoteImportAuthorizer } from './types';

/**
 * The import's permission checks for a real user: role permissions plus the same record rules the
 * ticket and project pages apply. `hasPermission` and `canReadQuote` are injected by a transport that
 * has its own (the REST API checks the API key's principal as well as the user).
 */
export function createOrderedQuoteImportAuthorizer(params: {
  tenant: string;
  user: IUserWithRoles;
  apiKeyId?: string | null;
  viaPrincipalUserId?: string | null;
  hasPermission?: OrderedQuoteImportAuthorizer['hasPermission'];
  canReadQuote: OrderedQuoteImportAuthorizer['canReadQuote'];
}): OrderedQuoteImportAuthorizer {
  const { tenant, user, apiKeyId } = params;
  const hasPermission: OrderedQuoteImportAuthorizer['hasPermission'] = params.hasPermission
    ?? ((resource, action) => userHasPermission({ ...user, tenant }, resource, action));
  const ticketUser = { ...user, apiKeyId };
  return {
    hasPermission,
    async authorizeQuote(conn, action, quote) {
      const subject = await resolveAuthorizationSubject(conn, { tenant, user, apiKeyId });
      return createQuoteActionAuthorizer(conn, subject, hasPermission)(action, quote);
    },
    async canUpdateTicket(conn, ticketId) {
      try {
        if (conn.isTransaction) {
          await authorizeTicketRecordMutation({
            trx: conn as Knex.Transaction, tenant, principal: { user: ticketUser },
            viaPrincipalUserId: params.viaPrincipalUserId, ticketId, action: 'update',
            requireUpdatePermission: true,
          });
        } else {
          await authorizeTicketRecordAccess({ trx: conn, tenant, user: ticketUser, ticketId, action: 'update' });
        }
        return true;
      } catch (error) {
        if (error instanceof TicketRecordAccessDeniedError || error instanceof TicketRecordNotFoundError
          || (error instanceof Error && error.message.startsWith('Permission denied'))) return false;
        throw error;
      }
    },
    async authorizeTicketCandidate(trx, candidate) {
      try {
        await authorizeTicketRecordCandidate({
          trx, tenant, user: ticketUser, viaPrincipalUserId: params.viaPrincipalUserId,
          candidate, requireCreatePermission: true, inheritedBillingProfile: true,
        });
      } catch (error) {
        if (error instanceof TicketDestinationOwnershipError) {
          throw new OrderedQuoteImportError('validation', error.message, ['options', 'new_ticket', error.field]);
        }
        if (error instanceof Error && error.message.startsWith('Permission denied')) {
          throw new OrderedQuoteImportError('forbidden', error.message, ['options', 'new_ticket']);
        }
        throw error;
      }
    },
    async canUpdateProject(conn, projectId) {
      const project = await tenantDb(conn, tenant).table('projects').where({ project_id: projectId }).first();
      if (!project) return false;
      const authorize = await createProjectReadAuthorizer(conn, tenant, user, 'update', apiKeyId);
      return authorize(project);
    },
    canReadQuote: params.canReadQuote,
  };
}
