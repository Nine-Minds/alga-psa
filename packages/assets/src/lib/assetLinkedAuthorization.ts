import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { hasPermission } from '@alga-psa/auth/rbac';
import { tenantDb } from '@alga-psa/db';
import { createProjectReadAuthorizer } from '@alga-psa/authorization/projectReadAuthorization';
import {
  authorizeTicketRecordAccess,
  createTicketAuthorizationContext,
  toTicketAuthorizationRecord,
  TicketRecordAccessDeniedError,
  type TicketRecordRow,
} from '@alga-psa/authorization/ticketRecordAuthorization';
import { createAssetReadContext, isAssetActionAllowed, isAssetReadAllowed } from './assetReadAuthorization';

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
    entityAction: 'read' | 'update';
  }
): Promise<void> {
  const { assetId, assetAction, entityType, entityId, entityAction } = input;
  const db = tenantDb(trx, tenant);
  if (!await hasPermission(user, 'asset', assetAction, trx)) {
    throw new Error(`Permission denied: Cannot ${assetAction} assets`);
  }
  const asset = await db.table('assets').where({ asset_id: assetId }).forUpdate().first('asset_id', 'client_id');
  const context = await createAssetReadContext(trx, tenant, user);
  if (!asset || !await isAssetReadAllowed(trx, tenant, context, asset)) throw new Error('Asset not found');
  if (assetAction !== 'read' && !await isAssetActionAllowed(trx, tenant, context, asset, assetAction)) {
    throw new Error(`Permission denied: Cannot ${assetAction} assets`);
  }
  if (entityType === 'ticket') {
    if (!await hasPermission(user, 'ticket', entityAction, trx)) throw new Error('Ticket not found');
    const ticketRow = await db.table('tickets').where({ ticket_id: entityId }).forUpdate().first<TicketRecordRow>();
    if (!ticketRow) throw new Error('Ticket not found');
    try {
      await authorizeTicketRecordAccess({ trx, tenant, user, ticketId: entityId, action: entityAction, ticketRow });
    } catch (error) {
      if (error instanceof TicketRecordAccessDeniedError) throw new Error('Ticket not found');
      throw error;
    }
    return;
  }

  if (entityType !== 'project') throw new Error('Invalid asset association type');
  if (!await hasPermission(user, 'project', entityAction, trx)) throw new Error('Project not found');
  const project = await db.table('projects').where({ project_id: entityId }).forUpdate().first();
  const authorize = await createProjectReadAuthorizer(trx, tenant, user, entityAction);
  if (!project || !await authorize(project)) throw new Error('Project not found');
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
