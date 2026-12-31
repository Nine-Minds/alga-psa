import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { CustodyError } from './errors';

/**
 * Client rule for receiving equipment on a ticket (S44, captain's decision 2026-12-12).
 *
 * - MSP-owned assets (`ownership = 'msp'`) are accepted whatever their client is (null or another client).
 * - A client-owned asset recorded on another client is refused with `client_mismatch` (details carry the
 *   asset id and `transferable: true`) unless the caller opts in with `transfer_to_ticket_client`.
 * - With the opt-in, the asset moves to the ticket's client in the caller's transaction after the
 *   record-level `asset:update` check, and an `asset_history` row records the change.
 *
 * Same rule as the delivery path in `@alga-psa/inventory` assetLink (`ownership !== 'msp' && client_id &&
 * client_id !== clientId` refuses). Never creates an asset.
 */
export type AssetClientAuthorizer = (assetId: string, options?: { transfer?: boolean }) => Promise<void>;

export interface TicketClientRef {
  ticket_id: string;
  ticket_number?: string | null;
  client_id: string;
}

export interface AssetClientRef {
  asset_id: string;
  client_id: string | null;
  ownership?: string | null;
  name?: string | null;
}

export function assetNeedsClientTransfer(asset: Pick<AssetClientRef, 'client_id' | 'ownership'>, clientId: string): boolean {
  return asset.ownership !== 'msp' && Boolean(asset.client_id) && asset.client_id !== clientId;
}

export async function reconcileAssetClientForTicket(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  asset: AssetClientRef,
  ticket: TicketClientRef,
  options: { transfer?: boolean; authorize?: AssetClientAuthorizer; message?: string }
): Promise<{ transferred: boolean }> {
  if (!assetNeedsClientTransfer(asset, ticket.client_id)) return { transferred: false };

  if (!options.transfer) {
    throw new CustodyError(
      'client_mismatch',
      options.message ?? 'This asset belongs to a different client than the ticket.',
      { assetId: asset.asset_id, transferable: true }
    );
  }
  // Fail closed: no authorizer means no write.
  if (!options.authorize) {
    throw new CustodyError('permission_denied', 'Permission denied: Cannot transfer this asset to another client.');
  }

  const db = tenantDb(trx, tenant);
  // Lock and re-read so a concurrent move cannot be overwritten; tenant-keyed, Citus-safe.
  const current = await db
    .table('assets')
    .where({ asset_id: asset.asset_id })
    .select('asset_id', 'client_id', 'ownership')
    .forUpdate()
    .first();
  if (!current) throw new CustodyError('asset_not_found', 'Asset not found.');
  if (!assetNeedsClientTransfer(current, ticket.client_id)) return { transferred: false };

  // Permission first: nothing is written until the actor is allowed to update this asset.
  await options.authorize(asset.asset_id, { transfer: true });

  const now = new Date().toISOString();
  await db.table('assets').where({ asset_id: asset.asset_id }).update({ client_id: ticket.client_id, updated_at: now });
  await db.table('asset_history').insert({
    tenant,
    asset_id: asset.asset_id,
    changed_by: actorUserId,
    change_type: 'updated',
    changes: JSON.stringify({
      client_id: ticket.client_id,
      previous_client_id: current.client_id,
      transferred_for_ticket_id: ticket.ticket_id,
      transferred_for_ticket_number: ticket.ticket_number ?? null,
    }),
    changed_at: now,
  });
  return { transferred: true };
}
