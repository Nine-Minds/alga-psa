'use server'

import { PasswordResetService } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import { isInteractiveUserType } from '@alga-psa/types';

import { recoverPassword } from '../useRegister';
import { redeemResetToken } from '../../lib/passwordReset';
import { assertSecuritySettingsPermission, SecuritySettingsPermissionError } from '../../lib/securitySettingsPermission';
import { withAuth } from '../../lib/withAuth';

export interface RequestResetResult {
  success: boolean;
  message: string;
  error?: string;
}

export interface VerifyResetTokenResult {
  success: boolean;
  user?: {
    user_id: string;
    username: string;
    email: string;
    first_name: string;
    last_name?: string;
    user_type: 'internal' | 'client';
  };
  error?: string;
}

export interface CompleteResetResult {
  success: boolean;
  message: string;
  error?: string;
}

export interface PasswordResetHistoryEntry {
  token_id: string;
  email: string;
  created_at: Date;
  expires_at: Date;
  used_at?: Date;
  status: 'used' | 'expired' | 'pending';
}

export interface PasswordResetHistoryPermissionError {
  readonly permissionError: string;
}

/**
 * Request a password reset for an email address
 * This is a public action that doesn't require authentication
 *
 * @deprecated Use `recoverPassword(email, portal)` directly. This adapter maps
 * the legacy `internal|client` userType to the canonical `msp|client` portal
 * parameter and delegates to `recoverPassword`, which mints the JWT consumed by
 * the deployed `/auth/password-reset/set-new-password` page and returns the same
 * enumeration-safe success value for every public outcome.
 */
export async function requestPasswordReset(
  email: string,
  userType: 'internal' | 'client' = 'internal'
): Promise<RequestResetResult> {
  // Only interactive types map to a portal; anything else is a no-op with the same
  // enumeration-safe result rather than being coerced to the MSP portal.
  if (isInteractiveUserType(userType)) {
    const result = await recoverPassword(email, userType === 'client' ? 'client' : 'msp');
    // Budget state depends only on the address's request count, never on whether an
    // account exists, so reporting it discloses nothing about accounts.
    if (result.status === 'rate_limited') {
      const minutes = result.retryAfterMinutes;
      return {
        success: false,
        message: `Too many requests for this address. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        error: 'rate_limited'
      };
    }
  }
  return {
    success: true,
    message: 'If an account exists with this email, you will receive a password reset link shortly.'
  };
}

/**
 * Verify a password reset token
 * This is a public action that doesn't require authentication
 */
export async function verifyPasswordResetToken(token: string): Promise<VerifyResetTokenResult> {
  try {
    if (!token) {
      return { success: false, error: 'Token is required' };
    }

    const verificationResult = await PasswordResetService.verifyToken(token);
    
    if (!verificationResult.valid) {
      return { success: false, error: verificationResult.error || 'Invalid or expired token' };
    }

    return {
      success: true,
      user: verificationResult.user
    };

  } catch (error) {
    console.error('Error verifying password reset token:', error);
    return { success: false, error: 'Failed to verify token' };
  }
}

/**
 * Complete password reset by setting new password
 * This is a public action that doesn't require authentication
 *
 * Same redemption as the set-new-password page (setNewPassword): single use,
 * scoped to the tenant and user the token row names.
 */
export async function completePasswordReset(
  token: string,
  newPassword: string
): Promise<CompleteResetResult> {
  try {
    if (!token || !newPassword) {
      return { success: false, message: 'Token and password are required', error: 'Missing required fields' };
    }

    // Validate password strength
    if (newPassword.length < 8) {
      return { success: false, message: 'Password must be at least 8 characters long', error: 'Password too short' };
    }

    // One redemption path for every reset surface: the token is claimed, the
    // password written to the token's own tenant and user, and every other
    // outstanding token of that user spent, all in one transaction.
    const completed = await redeemResetToken(token, newPassword);
    if (!completed) {
      return { success: false, message: 'Invalid or expired reset token', error: 'Invalid token' };
    }

    return {
      success: true,
      message: 'Your password has been successfully reset. You can now sign in with your new password.'
    };

  } catch (error) {
    console.error('Error completing password reset:', error);
    return { success: false, message: 'Failed to reset password', error: 'System error' };
  }
}

/**
 * Get a user's password reset history for audit purposes.
 * Requires a signed-in user with `security_settings:read`; there is no
 * exception for reading one's own history. A caller without the permission
 * receives a typed permission error before any history is read.
 */
export const getPasswordResetHistory = withAuth(async (
  currentUser,
  { tenant },
  userId: string
): Promise<PasswordResetHistoryEntry[] | PasswordResetHistoryPermissionError> => {
  const { knex } = await createTenantKnex(tenant);
  try {
    await assertSecuritySettingsPermission(currentUser, 'read', knex);
  } catch (error) {
    if (error instanceof SecuritySettingsPermissionError) {
      return { permissionError: 'Permission denied: You do not have permission to view password reset history.' };
    }
    throw error;
  }

  try {
    const history = await PasswordResetService.getResetHistory(userId, tenant);
    
    return history.map(token => ({
      token_id: token.token_id,
      email: token.email,
      created_at: token.created_at,
      expires_at: token.expires_at,
      used_at: token.used_at,
      status: token.used_at ? 'used' : (new Date(token.expires_at) < new Date() ? 'expired' : 'pending')
    }));

  } catch (error) {
    console.error('Error fetching password reset history:', error);
    return [];
  }
});
