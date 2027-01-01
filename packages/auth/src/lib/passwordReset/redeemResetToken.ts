import type { Knex } from 'knex';
import { revokeRememberDeviceTokens, runWithTenant, tenantDb } from '@alga-psa/db';
import { hashPassword } from '@alga-psa/core/encryption';
import logger from '@alga-psa/core/logger';

import { PasswordResetService } from '../../services/PasswordResetService';
import { isPasswordResetPermitted } from '../passwordLoginGate';
import type { ResolvedResetSubject } from './types';

/**
 * Redeem a reset token: set `newPassword` on the one user the token names.
 *
 * A PasswordResetService token is claimed, checked against tenant login policy
 * and written in one transaction, so it is spent exactly once and only on its
 * own tenant's user; a refused redemption leaves it unspent. Anything that is
 * not a service token (any JWT included) is refused without hashing or writing.
 *
 * The token is checked before the password is hashed, so an unusable token
 * costs no hash and the claiming transaction stays short.
 *
 * Returns false for every invalid, spent, stale or refused token alike.
 */
export async function redeemResetToken(token: string, newPassword: string): Promise<boolean> {
  if (!PasswordResetService.isServiceToken(token)) {
    return false;
  }
  if (!(await PasswordResetService.resolveToken(token))) {
    return false;
  }
  const hashedPassword = await hashPassword(newPassword);
  // Re-verified inside the claim: the read above is only a cheap early refusal.
  return PasswordResetService.redeemToken(token, (trx, resolved) =>
    writeResetPassword(trx, resolved, hashedPassword)
  );
}

async function writeResetPassword(
  trx: Knex.Transaction,
  { subject, user }: ResolvedResetSubject,
  hashedPassword: string
): Promise<boolean> {
  const { tenant, user_id } = subject;

  // Tenant login policy: a token minted before SSO was required must not set a password afterwards.
  if (!(await isPasswordResetPermitted(user, 'password_reset_complete'))) {
    return false;
  }

  const updated = await tenantDb(trx, tenant).table('users')
    .where({ user_id })
    .update({ hashed_password: hashedPassword, updated_at: trx.fn.now() });
  if (updated !== 1) {
    throw new Error(`Expected to reset one password for user ${user_id} in tenant ${tenant}; updated ${updated}`);
  }

  // A password reset invalidates remembered devices (they must pass TOTP again), in the same transaction.
  await revokeRememberDeviceTokens(trx, { tenant, userId: user_id });

  // Bookkeeping runs in savepoints: a failure there must not abort the password write.
  await runWithTenant(tenant, async () => {
    try {
      const { UserPreferences } = await import('@alga-psa/db');
      await trx.transaction(async (savepoint) => {
        await UserPreferences.upsert(savepoint, {
          user_id,
          setting_name: 'has_reset_password',
          setting_value: true,
          updated_at: new Date(),
        });
        await UserPreferences.upsert(savepoint, {
          user_id,
          setting_name: 'must_change_password',
          setting_value: false,
          updated_at: new Date(),
        });
      });
    } catch (error) {
      logger.warn('[passwordReset] Failed to update password reset preferences', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  try {
    await trx.transaction(async (savepoint) => {
      await tenantDb(savepoint, tenant).table('audit_logs').insert({
        audit_id: savepoint.raw('gen_random_uuid()'),
        tenant,
        table_name: 'users',
        operation: 'PASSWORD_RESET',
        record_id: user_id,
        changed_data: {},
        details: { operation: 'password_reset_completed', user_type: subject.user_type },
        user_id,
        timestamp: savepoint.fn.now(),
      });
    });
  } catch (error) {
    logger.warn('[passwordReset] Failed to log password reset audit', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logger.info('Password reset completed', { tenant, user_id, user_type: subject.user_type });
  return true;
}
