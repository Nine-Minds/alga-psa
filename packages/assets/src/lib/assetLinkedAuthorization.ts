import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import { CodedError } from '@alga-psa/ui/lib/errorHandling';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import {
  createTicketAuthorizationContext,
  toTicketAuthorizationRecord,
  type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { authorizeTicketUpdate } from '@alga-psa/shared/services/tickets/ticketAssigneeCore';
import { createAssetReadContext, isAssetActionAllowed, isAssetReadAllowed } from './assetReadAuthorization';

const refusal = (message: string, messageKey: string) => new CodedError(message, 'PERMISSION_DENIED', messageKey);

export const removeLinkDenied = (message: string) => refusal(message, 'msp/assets:errors.asset.removeLinkDenied');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What `authorizeTicketUpdate` throws when it refuses, as opposed to a write that fails validation. */
const TICKET_UPDATE_REFUSALS = new Set(['Ticket not found', 'Permission denied: Cannot update tickets']);

/**
 * Ticket update refusals conceal the ticket. Someone who can already read it
 * learns nothing from being told the permission is what they lack; anyone else
 * keeps the concealed answer. Returns the error to throw.
 */
export async function explainTicketUpdateRefusal(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  ticketId: string,
  error: unknown,
): Promise<unknown> {
  if (!(error instanceof Error) || !TICKET_UPDATE_REFUSALS.has(error.message)) return error;
  // A malformed id names no ticket, and querying it would abort the transaction.
  if (!UUID_PATTERN.test(ticketId)) return error;
  const ticket = await tenantDb(trx, tenant).table('tickets').where({ ticket_id: ticketId }).first();
  if (!ticket || !await (await createAssetLinkedTicketReader(trx, tenant, user))(ticket)) return error;
  return refusal('Permission denied: You do not have permission to update this ticket', 'msp/assets:errors.asset.ticketUpdateDenied');
}

/** Authorize both sides of a link under the same transaction as the mutation. */
export async function authorizeAssetLinkedRecord(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  input: {
    assetId: string;
    assetAction: 'read' | 'update' | 'delete';
    entityType: 'ticket' | 'project';
    entityId: string;
    entityAction: 'update';
    /** The ticket write that follows makes the ticket decision itself (`assignTicketToUser`), so only the asset is decided here. */
    ticketCheckedByWrite?: boolean;
  }
): Promise<void> {
  const { assetId, assetAction, entityType, entityId, entityAction } = input;
  const db = tenantDb(trx, tenant);
  if (!await hasPermission(user, 'asset', assetAction, trx)) {
    throw new Error(`Permission denied: Cannot ${assetAction} assets`);
  }
  const assetDenied = (message: string) => assetAction === 'delete' ? removeLinkDenied(message) : new Error(message);
  const asset = await db.table('assets').where({ asset_id: assetId }).forUpdate().first('asset_id', 'client_id');
  const context = await createAssetReadContext(trx, tenant, user);
  if (!asset || !await isAssetReadAllowed(trx, tenant, context, asset)) throw new Error('Asset not found');
  if (assetAction !== 'read' && !await isAssetActionAllowed(trx, tenant, context, asset, assetAction)) {
    throw assetDenied(`Permission denied: Cannot ${assetAction} assets`);
  }
  if (entityType === 'ticket') {
    // MSP principal, ticket:update, locked row and concealed record decision: the same guard as assignment.
    if (!input.ticketCheckedByWrite) {
      try {
        await authorizeTicketUpdate(trx, { tenant, user, ticketId: entityId });
      } catch (error) {
        throw await explainTicketUpdateRefusal(trx, tenant, user, entityId, error);
      }
    }
    return;
  }

  if (entityType !== 'project') throw new Error('Invalid asset association type');
  const project = await db.table('projects').where({ project_id: entityId }).forUpdate().first();
  const authorize = await createProjectReadAuthorizer(trx, tenant, user, entityAction);
  if (project && await hasPermission(user, 'project', entityAction, trx) && await authorize(project)) return;

  // As for tickets: only a reader is told the update permission is what is missing.
  if (project && await hasPermission(user, 'project', 'read', trx)
    && await (await createProjectReadAuthorizer(trx, tenant, user, 'read'))(project)) {
    throw refusal('Permission denied: You do not have permission to update this project', 'msp/assets:errors.asset.projectUpdateDenied');
  }
  throw new Error('Project not found');
}

/** One request-local ticket policy for all tickets joined into an asset read. */
export async function createAssetLinkedTicketReader(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles
) {
  if (!await hasPermission(user, 'ticket', 'read', trx)) return async (_ticket: TicketRecordRow) => null;
  const { authorizationKernel, authorizationSubject, selectedBoardIds, contactVisibility, requestCache } =
    await createTicketAuthorizationContext(trx, tenant, user);
  return async (ticket: TicketRecordRow) => {
    const decision = await authorizationKernel.authorizeResource({
      subject: authorizationSubject,
      resource: { type: 'ticket', action: 'read', id: ticket.ticket_id },
      record: toTicketAuthorizationRecord(ticket),
      selectedBoardIds,
      contactVisibility,
      requestCache,
      knex: trx,
    });
    return decision.allowed ? decision : null;
  };
}
