import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  createAssetReadContext,
  filterAssetsAllowedForAction,
  isAssetClientActionAllowed,
  type AssetAuthUser,
} from './assetReadAuthorization';

type GroupScope = { client_id: string; group_id: string };
type AssetScope = { asset_id: string; client_id: string | null };
export type AssetGroupOperation = {
  action: 'read' | 'update';
  groupId?: string;
  clientId?: string;
  assetIds?: readonly string[];
  requireExistingMembers?: boolean;
  /** Additional caller policy composed with normal asset authorization for every member. */
  additionalReadCheck?: (trx: Knex | Knex.Transaction, assetId: string) => Promise<boolean>;
};

const SCOPE_DENIED = { assetGroupScopeDenied: true } as const;
export function isAssetGroupScopeDenied(value: unknown): value is typeof SCOPE_DENIED {
  return value === SCOPE_DENIED;
}

/** Run the operation only after resolving and authorizing its full scope on this transaction. */
export async function withAuthorizedAssetGroup<T>(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  input: AssetGroupOperation,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T | typeof SCOPE_DENIED> {
  if (!await isAssetGroupOperationAllowed(trx, tenant, user, input, true)) return SCOPE_DENIED;
  return work(trx);
}

/**
 * Authorize a group as one record: its client and every member must be in scope.
 * A mixed-scope group is denied as a whole so neither its existence nor its
 * accessible subset can be used to reveal the restricted members.
 */
export async function isAssetGroupOperationAllowed(
  trx: Knex | Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  input: AssetGroupOperation,
  lockGroup = false,
): Promise<boolean> {
  const db = tenantDb(trx, tenant);
  let group: GroupScope | undefined;
  let clientId = input.clientId;

  if (input.groupId) {
    const query = db.table('asset_groups').where({ group_id: input.groupId });
    if (lockGroup) {
      if (input.action === 'update') query.forUpdate();
      else query.forShare();
    }
    group = await query.first<GroupScope>('group_id', 'client_id');
    if (!group || (clientId && group.client_id !== clientId)) return false;
    clientId = group.client_id;
  }
  if (!clientId) return false;

  // Verify the caller-supplied client is tenant-local before using it as the
  // record scope for a group that does not exist yet.
  const client = await db.table('clients').where({ client_id: clientId }).first('client_id');
  if (!client) return false;

  const memberIds = group
    ? await db.table('asset_group_members').where({ group_id: group.group_id }).pluck('asset_id') as string[]
    : [];
  if (input.requireExistingMembers && input.assetIds?.some((id) => !memberIds.includes(id))) return false;
  const allAssetIds = Array.from(new Set([...memberIds, ...(input.assetIds ?? [])]));
  let assets: AssetScope[] = [];
  if (allAssetIds.length > 0) {
    assets = await db.table('assets')
      .whereIn('asset_id', allAssetIds)
      .select<AssetScope[]>('asset_id', 'client_id');
    // Unknown IDs and assets from another client are rejected before writes.
    if (assets.length !== allAssetIds.length || assets.some((asset) => asset.client_id !== clientId)) return false;
  }

  const context = await createAssetReadContext(trx, tenant, user);
  if (!await isAssetClientActionAllowed(trx, tenant, context, clientId, input.action)) return false;
  const allowed = await filterAssetsAllowedForAction(trx, tenant, context, assets, input.action);
  if (allowed.length !== assets.length) return false;

  if (input.action === 'read' && input.additionalReadCheck) {
    for (const asset of assets) {
      if (!await input.additionalReadCheck(trx, asset.asset_id)) return false;
    }
  }
  return true;
}

/** Resolve the stable set of groups whose entire membership is visible. */
export async function listAuthorizedAssetGroupIds(
  trx: Knex.Transaction,
  tenant: string,
  user: AssetAuthUser,
  clientId: string,
): Promise<string[] | typeof SCOPE_DENIED> {
  if (!await isAssetGroupOperationAllowed(trx, tenant, user, { action: 'read', clientId })) return SCOPE_DENIED;
  const candidates: string[] = await tenantDb(trx, tenant).table('asset_groups')
    .where({ client_id: clientId }).orderBy('group_id').pluck('group_id');
  const allowed: string[] = [];
  for (const groupId of candidates) {
    const result = await withAuthorizedAssetGroup(trx, tenant, user, { action: 'read', groupId }, async () => groupId);
    if (!isAssetGroupScopeDenied(result)) allowed.push(result);
  }
  return allowed;
}
