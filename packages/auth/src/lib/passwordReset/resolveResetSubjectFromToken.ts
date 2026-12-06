import { PasswordResetService } from '../../services/PasswordResetService';
import type { ResolvedResetSubject } from './types';

/**
 * Redemption-time resolution: the user a reset token was minted for, or null.
 * Only PasswordResetService tokens resolve (single-use, tenant-bound, stored
 * server-side). Anything else, including any JWT, is an invalid token. Null is
 * deliberately indistinguishable to callers.
 * Read-only: resolving never spends a token (see redeemResetToken).
 */
export async function resolveResetSubjectFromToken(token: string): Promise<ResolvedResetSubject | null> {
  if (!PasswordResetService.isServiceToken(token)) {
    return null;
  }
  return PasswordResetService.resolveToken(token);
}
