import type { Knex } from 'knex';

/**
 * Revoke every unrevoked remember-device (known-device 2FA skip) token for a user.
 * Call whenever the password changes or the second factor is enabled, disabled, reset or re-enrolled,
 * so a token issued before the event can no longer skip TOTP.
 * Lives in @alga-psa/db so models and low-level packages can call it without importing @alga-psa/auth.
 */
export async function revokeRememberDeviceTokens(
  knexOrTrx: Knex | Knex.Transaction,
  params: { tenant: string; userId: string; now?: Date },
): Promise<number> {
  const n = await knexOrTrx('remember_device_tokens')
    .where({ tenant: params.tenant, user_id: params.userId })
    .whereNull('revoked_at')
    .update({ revoked_at: params.now ?? new Date() });
  return Number(n);
}
