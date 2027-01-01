import type { Knex } from 'knex';
import {
  assertUserRoleFloor,
  isUserRoleFloorRejected,
  registerAfterCommit,
  tenantDb,
  type UserRoleFloorResult,
} from '@alga-psa/db';
import { deleteMcpWebhooksForOwner } from 'server/src/lib/webhooks/ownerLifecycle';

export async function revokeScimUserSessions(
  trx: Knex.Transaction,
  tenant: string,
  userId: string
): Promise<void> {
  await tenantDb(trx, tenant).table('sessions')
    .where('user_id', userId)
    .whereNull('revoked_at')
    .update({
      revoked_at: trx.fn.now(),
      revoked_reason: 'scim',
      updated_at: trx.fn.now(),
    });
}

/**
 * The only way SCIM deactivates a user. A refusal by the role floor is returned
 * before anything is written; the caller reports it and must roll back.
 *
 * The floor lock comes before any row lock (role floor, SCIM row, seat, user
 * row), so a caller that locks rows must take `lockUserRoleFloor` first.
 */
export async function deactivateScimUser(
  trx: Knex.Transaction,
  tenant: string,
  userId: string
): Promise<UserRoleFloorResult> {
  const floor = await assertUserRoleFloor(trx, tenant, { kind: 'deactivate_user', userId });
  if (isUserRoleFloorRejected(floor)) return floor;

  await tenantDb(trx, tenant).table('users').where('user_id', userId).update({
    is_inactive: true,
    updated_at: trx.fn.now(),
  });
  await revokeScimUserSessions(trx, tenant, userId);
  registerAfterCommit(trx, async () => {
    await deleteMcpWebhooksForOwner(tenant, { ownerUserId: userId });
  }, `MCP subscription cleanup user=${userId}`);
  return floor;
}
