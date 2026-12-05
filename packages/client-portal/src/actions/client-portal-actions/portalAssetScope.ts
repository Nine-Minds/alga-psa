/* eslint-disable custom-rules/no-feature-to-feature-imports -- The portal's asset gate composes asset feature APIs for client-facing read views. */

/**
 * The client portal's one gate onto `assets`.
 *
 * Extracted from client-assets.ts so the portal's device list and the portal's
 * warranty / site-audit reports cannot drift apart: the same visibility
 * resolution, the same `applyAssetVisibilityFilter` columns and the same column
 * allow-list serve all of them. A plain module rather than a `'use server'`
 * one, because a server-action file may only export async functions — a
 * constant such as {@link PORTAL_ASSET_COLUMNS} could not live there.
 */

import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { Asset, IUserWithRoles } from '@alga-psa/types';
import { isClientUserType } from '@alga-psa/types';
import { applyAssetVisibilityFilter, type ContactVisibilityContext } from '@alga-psa/authorization/portal/visibility';
import { getClientContactVisibilityContext } from './visibilityResolver';

export function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

export function serializeAsset(asset: Asset & Record<string, unknown>): Asset {
  const toIso = (v: unknown) =>
    v instanceof Date ? v.toISOString() : (v as string | undefined);
  return {
    ...asset,
    created_at: toIso(asset.created_at) as string,
    updated_at: toIso(asset.updated_at) as string,
    purchase_date: toIso(asset.purchase_date) as string | undefined,
    warranty_end_date: toIso(asset.warranty_end_date) as string | undefined,
  };
}

/**
 * The portal user's visibility context. Assets are scoped by the group's
 * `asset_scope` (client-wide, or only devices assigned to the contact and
 * their reports), so every read goes through `scopedAssets`.
 *
 * This is also the "is this really a portal user of some client" gate: an
 * internal user and a user with no contact are both refused here, before any
 * query runs.
 */
export async function resolveAssetVisibility(
  trx: Knex.Transaction,
  user: IUserWithRoles,
  tenant: string,
): Promise<ContactVisibilityContext> {
  if (!isClientUserType(user.user_type)) {
    throw new Error('Unauthorized: Invalid user type for client portal');
  }
  if (!user.contact_id) {
    throw new Error('Unauthorized: Contact information not found');
  }
  return getClientContactVisibilityContext(trx, tenant, user.contact_id);
}

/** Assets of the user's client, narrowed by their asset scope. The only way the portal reads `assets`. */
export function scopedAssets(
  trx: Knex | Knex.Transaction,
  tenant: string,
  visibility: ContactVisibilityContext,
): Knex.QueryBuilder {
  return applyAssetVisibilityFilter(tenantScopedTable(trx, 'assets', tenant), visibility, {
    clientColumn: 'assets.client_id',
    contactColumn: 'assets.contact_name_id',
    // FR-E7 / FR-E7b: a shared-workspace member is visible to its users.
    sharedWorkspace: { sharedWorkspaceIdColumn: 'assets.asset_id' },
  });
}

/** Re-evaluate the same resolved portal visibility policy for every group member. */
export function portalAssetReadCheck(
  tenant: string,
  visibility: ContactVisibilityContext,
): (trx: Knex | Knex.Transaction, assetId: string) => Promise<boolean> {
  return async (trx, assetId) => Boolean(
    await scopedAssets(trx, tenant, visibility)
      .where('assets.asset_id', assetId)
      .first('assets.asset_id'),
  );
}

/**
 * What a client user may see of a device.
 *
 * An allow-list rather than `assets.*`: the MSP's commercial columns —
 * purchase cost and currency, supplier, order number, billing profile — sit on
 * the same row, and `select *` shipped every one of them to the browser. Add a
 * column here only when the portal is meant to show it.
 */
export const PORTAL_ASSET_COLUMNS = [
  'assets.asset_id',
  'assets.tenant',
  'assets.client_id',
  'assets.asset_type',
  'assets.asset_tag',
  'assets.serial_number',
  'assets.name',
  'assets.status',
  'assets.location_id',
  'assets.location',
  'assets.purchase_date',
  'assets.warranty_end_date',
  'assets.created_at',
  'assets.updated_at',
] as const;

export type { ContactVisibilityContext };
