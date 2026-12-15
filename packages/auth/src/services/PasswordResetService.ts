import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { isInteractiveUserType, type IUser } from '@alga-psa/types';
import type { ResetUserType, ResolvedResetSubject, ResetSubject } from '../lib/passwordReset/types';
import { checkPasswordResetLimit, formatRateLimitError } from '../lib/security/rateLimiting';
import crypto from 'crypto';
import { Knex } from 'knex';
import { getCurrentUser } from '../lib/getCurrentUser';

export interface PasswordResetToken {
  token_id: string;
  user_id: string;
  token_hash: string;  // Changed from token to token_hash
  email: string;
  user_type: 'internal' | 'client';
  expires_at: Date;
  created_at: Date;
  used_at?: Date;
  metadata: Record<string, any>;
}

export interface TokenVerificationResult {
  valid: boolean;
  tenant?: string;
  user?: {
    user_id: string;
    username: string;
    email: string;
    first_name: string;
    last_name?: string;
    user_type: 'internal' | 'client';
  };
  token?: PasswordResetToken;
  error?: string;
}

const PASSWORD_RESET_TENANT_DISCOVERY = 'tenant-discovery';
const INVALID_TOKEN = 'Invalid or expired reset token';

/** Thrown inside a redeem transaction to roll the token claim back with the refused work. */
class ResetWorkRefused extends Error {}

type LiveTokenRow = PasswordResetToken & { tenant: string };

function toVerificationResult({ row, resolved }: { row: LiveTokenRow; resolved: ResolvedResetSubject }): TokenVerificationResult {
  const { subject, user } = resolved;
  return {
    valid: true,
    tenant: subject.tenant,
    user: {
      user_id: subject.user_id,
      username: user.username,
      email: user.email,
      first_name: user.first_name ?? '',
      last_name: user.last_name ?? undefined,
      user_type: subject.user_type,
    },
    token: {
      token_id: row.token_id,
      user_id: row.user_id,
      token_hash: row.token_hash, // the hash, never the plaintext
      email: row.email,
      user_type: row.user_type,
      expires_at: row.expires_at,
      created_at: row.created_at,
      used_at: row.used_at,
      metadata: row.metadata,
    },
  };
}

function tenantScopedTable(conn: Knex | Knex.Transaction, table: string, tenant: string) {
  return tenantDb(conn, tenant).table(table);
}

export class PasswordResetService {
  /**
   * Generate a cryptographically secure token
   */
  static generateSecureToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Hash a token using SHA256
   */
  static hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /** True when `token` has the shape this service mints (64 hex characters). */
  static isServiceToken(token: string): boolean {
    return /^[0-9a-f]{64}$/i.test(token);
  }

  /**
   * Fingerprint of a user's stored password hash. A token remembers the
   * fingerprint it was minted against and is dead once the password changes,
   * whichever path changed it.
   */
  static passwordFingerprint(hashedPassword: string | null | undefined): string {
    return crypto.createHash('sha256').update(`password-reset:${hashedPassword ?? ''}`).digest('hex');
  }

  /**
   * Mint a token for one subject: hashed at rest, bound to the subject's tenant
   * and user_id, valid for one hour, single use, and only for the password the
   * user has now. Any earlier unused token for the user is invalidated.
   *
   * The rate limit is the caller's: a request that fans out over several tenants
   * is one request and is charged once before subjects are resolved.
   *
   * Returns the plaintext token (the only time it exists), or null when the
   * subject no longer names an active interactive user with that email and type.
   */
  static async issueToken(subject: ResetSubject): Promise<string | null> {
    if (!isInteractiveUserType(subject.user_type)) {
      return null;
    }
    const { knex } = await createTenantKnex(subject.tenant);
    const minted = await withTransaction(knex, (trx) => this.issueTokenInTransaction(trx, subject));
    return minted?.token ?? null;
  }

  private static async issueTokenInTransaction(
    trx: Knex.Transaction,
    subject: ResetSubject
  ): Promise<{ token: string; tokenId: string } | null> {
    const { tenant } = subject;

    // Clean up expired tokens for this tenant before creating a new one
    // This helps keep the table clean without relying on scheduled jobs
    await tenantScopedTable(trx, 'password_reset_tokens', tenant)
      .where('expires_at', '<', trx.fn.now())
      .del();

    const user = await tenantScopedTable(trx, 'users', tenant)
      .where({ user_id: subject.user_id })
      .select('user_id', 'email', 'user_type', 'is_inactive', 'hashed_password')
      .first();
    if (
      !user ||
      user.is_inactive ||
      user.user_type !== subject.user_type ||
      !isInteractiveUserType(user.user_type) ||
      String(user.email).trim().toLowerCase() !== subject.email
    ) {
      return null;
    }

    const token = this.generateSecureToken();

    await this.invalidateOutstandingTokens(trx, tenant, user.user_id, 'new_token_requested');

    const [row] = await tenantScopedTable(trx, 'password_reset_tokens', tenant).insert({
      tenant,
      user_id: user.user_id,
      token_hash: this.hashToken(token), // Store the hash, not the plaintext
      email: subject.email,
      user_type: subject.user_type,
      // Use DB time for expiration: now() + 1 hour
      expires_at: trx.raw("now() + interval '1 hour'"),
      metadata: {
        ip_address: null,
        user_agent: null,
        requested_by: user.user_id,
        password_fingerprint: this.passwordFingerprint(user.hashed_password),
      },
    }).returning(['token_id', 'user_id']); // Don't return the hash

    return { token, tokenId: row.token_id };
  }

  /** Spends every unused token of one user. */
  private static async invalidateOutstandingTokens(
    trx: Knex.Transaction,
    tenant: string,
    userId: string,
    reason: string
  ): Promise<void> {
    await tenantScopedTable(trx, 'password_reset_tokens', tenant)
      .where({ user_id: userId, used_at: null })
      .update({
        used_at: trx.fn.now(),
        metadata: trx.raw('metadata || ?', [JSON.stringify({
          invalidated: true,
          invalidated_at: new Date().toISOString(),
          reason,
        })]),
      });
  }

  /**
   * Create a new password reset token with transaction support.
   * Rate-limited per email; resolves the user inside `tenant` only.
   */
  static async createResetTokenWithTransaction(
    email: string,
    userType: 'internal' | 'client',
    trx: Knex.Transaction,
    tenant: string
  ): Promise<{
    success: boolean;
    tokenId?: string;
    token?: string;
    userId?: string;
    error?: string;
  }> {
    // Recovery only ever applies to interactive users; a non-interactive target never gets a token.
    if (!isInteractiveUserType(userType)) {
      return { success: false, error: 'Password reset is not available for this account type' };
    }

    try {
      // Check rate limit
      const rateLimitResult = await checkPasswordResetLimit(email);
      if (!rateLimitResult.success) {
        const errorMessage = await formatRateLimitError(rateLimitResult.msBeforeNext);
        return { success: false, error: errorMessage };
      }

      const normalizedEmail = email.trim().toLowerCase();
      const user = await tenantScopedTable(trx, 'users', tenant)
        .where({ email: normalizedEmail, user_type: userType, is_inactive: false })
        .select('user_id')
        .first();

      const minted = user
        ? await this.issueTokenInTransaction(trx, {
            tenant,
            user_id: user.user_id,
            email: normalizedEmail,
            user_type: userType,
          })
        : null;
      if (!minted) {
        // Don't reveal if user exists or not for security
        return { success: true, tokenId: 'dummy', token: 'dummy', userId: 'dummy' };
      }
      return { success: true, tokenId: minted.tokenId, token: minted.token, userId: user.user_id };
    } catch (error) {
      console.error('Error creating password reset token:', error);
      return { success: false, error: 'Failed to create reset token' };
    }
  }

  /**
   * Create a new password reset token (non-transactional version)
   * @param email - User's email address
   * @param userType - Type of user (internal or client)
   * @param tenantId - Optional tenant ID. If not provided, will try to get from current user or context.
   */
  static async createResetToken(
    email: string,
    userType: 'internal' | 'client' = 'internal',
    tenantId?: string
  ): Promise<{
    success: boolean;
    tokenId?: string;
    token?: string;
    userId?: string;
    error?: string;
  }> {
    try {
      const { knex, tenant } = await createTenantKnex(tenantId);

      if (!tenant) {
        return { success: false, error: 'Tenant context is required' };
      }

      // Use withTransaction helper for proper connection management
      return await withTransaction(knex, async (trx) => {
        return await this.createResetTokenWithTransaction(email, userType, trx, tenant);
      });

    } catch (error) {
      console.error('Error creating password reset token:', error);
      return { success: false, error: 'Failed to create reset token' };
    }
  }

  /**
   * Verify a password reset token
   *
   * The token is the credential: its hash names exactly one row, and that row's
   * tenant and user_id are the only tenant and user it can ever act on. The
   * tenant is read off the token's own row (PASSWORD_RESET_TENANT_DISCOVERY);
   * nothing the caller supplies can redirect it.
   *
   * @param token - The token to verify
   * @param tenantId - Connection context only; it does not restrict which tenant's token is accepted.
   */
  static async verifyToken(token: string, tenantId?: string): Promise<TokenVerificationResult> {
    try {
      const { knex } = await createTenantKnex(tenantId);
      return await withTransaction(knex, async (trx) => {
        const found = await this.loadLiveToken(trx, token);
        return found ? toVerificationResult(found) : { valid: false, error: INVALID_TOKEN };
      });
    } catch (error) {
      console.error('Error verifying password reset token:', error);
      return { valid: false, error: 'Failed to verify token' };
    }
  }

  /**
   * The subject a live token names, without spending it. Null for an unknown,
   * expired, used or stale token (indistinguishable on purpose).
   */
  static async resolveToken(token: string): Promise<ResolvedResetSubject | null> {
    if (!this.isServiceToken(token)) {
      return null;
    }
    try {
      const { knex } = await createTenantKnex();
      return await withTransaction(knex, async (trx) => {
        const found = await this.loadLiveToken(trx, token);
        return found ? found.resolved : null;
      });
    } catch (error) {
      console.error('Error resolving password reset token:', error);
      return null;
    }
  }

  /**
   * Spend a token exactly once. In one transaction: find the live token, claim
   * it (row-locked, so two concurrent redeemers cannot both win), run `work`
   * against the subject the token row names, then invalidate every other unused
   * token of that user. If `work` returns false or throws, the claim rolls back
   * with it and the token stays usable.
   *
   * `work` must scope its writes to `resolved.subject.tenant` and
   * `resolved.subject.user_id`; both come from the token row, never the caller.
   */
  static async redeemToken(
    token: string,
    work: (trx: Knex.Transaction, resolved: ResolvedResetSubject) => Promise<boolean>
  ): Promise<boolean> {
    if (!this.isServiceToken(token)) {
      return false;
    }
    try {
      const { knex } = await createTenantKnex();
      return await withTransaction(knex, async (trx) => {
        const found = await this.loadLiveToken(trx, token);
        if (!found) {
          return false;
        }
        const { subject } = found.resolved;

        const claimed = await tenantScopedTable(trx, 'password_reset_tokens', subject.tenant)
          .where({ token_id: found.row.token_id, user_id: subject.user_id, used_at: null })
          .update({
            used_at: trx.fn.now(),
            metadata: trx.raw('metadata || ?', [JSON.stringify({ used: true, used_at: new Date().toISOString() })]),
          });
        if (claimed !== 1) {
          return false;
        }

        if (!(await work(trx, found.resolved))) {
          // Refusing a reset must not burn the link.
          throw new ResetWorkRefused();
        }

        await this.invalidateOutstandingTokens(trx, subject.tenant, subject.user_id, 'password_reset_completed');
        return true;
      });
    } catch (error) {
      if (!(error instanceof ResetWorkRefused)) {
        console.error('Error redeeming password reset token:', error);
      }
      return false;
    }
  }

  /**
   * The live token row for `token` and the subject it names, or null. Live means:
   * unused, unexpired, minted against the user's current password, and naming an
   * active interactive user whose email and type still match the token.
   */
  private static async loadLiveToken(
    trx: Knex.Transaction,
    token: string
  ): Promise<{ row: LiveTokenRow; resolved: ResolvedResetSubject } | null> {
    const tokenHash = this.hashToken(token);

    // Learn the token's tenant from its own row. This is the one cross-tenant
    // read; every query after it is scoped to that tenant.
    const tokenInfo = await tenantDb(trx, PASSWORD_RESET_TENANT_DISCOVERY)
      .unscoped('password_reset_tokens', 'tenant discovery from password reset token')
      .where({ token_hash: tokenHash, used_at: null })
      .where('expires_at', '>', trx.fn.now())
      .select('tenant')
      .first();
    if (!tokenInfo) {
      return null;
    }
    const tenant: string = tokenInfo.tenant;

    // Clean up expired tokens for this tenant (single-shard query)
    await tenantScopedTable(trx, 'password_reset_tokens', tenant)
      .where('expires_at', '<', trx.fn.now())
      .del();

    const row = (await tenantScopedTable(trx, 'password_reset_tokens', tenant)
      .where({ token_hash: tokenHash, used_at: null })
      .where('expires_at', '>', trx.fn.now())
      .first()) as LiveTokenRow | undefined;
    if (!row) {
      return null;
    }

    const user = (await tenantScopedTable(trx, 'users', tenant)
      .where({ user_id: row.user_id })
      .first()) as (IUser & { hashed_password?: string | null }) | undefined;
    const tokenEmail = String(row.email ?? '').trim().toLowerCase();
    if (
      !user ||
      user.is_inactive ||
      !isInteractiveUserType(user.user_type) ||
      user.user_type !== row.user_type ||
      String(user.email ?? '').trim().toLowerCase() !== tokenEmail ||
      row.metadata?.password_fingerprint !== this.passwordFingerprint(user.hashed_password)
    ) {
      return null;
    }

    return {
      row,
      resolved: {
        subject: { tenant, user_id: user.user_id, email: tokenEmail, user_type: user.user_type as ResetUserType },
        user,
      },
    };
  }

  /**
   * Mark a token as used
   * @param token - The token to mark as used
   * @param tenantId - Optional tenant ID for connection context. Token lookup will find the actual tenant.
   */
  static async markTokenAsUsed(token: string, tenantId?: string): Promise<boolean> {
    try {
      const { knex } = await createTenantKnex(tenantId);

      // Hash the token for comparison
      const tokenHash = this.hashToken(token);

      // Use withTransaction helper for proper connection management
      return await withTransaction(knex, async (trx) => {
        // First get the token info to find its tenant
        const tokenInfo = await tenantDb(trx, PASSWORD_RESET_TENANT_DISCOVERY)
          .unscoped('password_reset_tokens', 'tenant discovery from password reset token use')
          .where({
            token_hash: tokenHash,  // Compare hashes
            used_at: null
          })
          .select('tenant')
          .first();

        if (!tokenInfo) {
          return false;
        }

        const updateCount = await tenantScopedTable(trx, 'password_reset_tokens', tokenInfo.tenant)
          .where({
            token_hash: tokenHash,  // Compare hashes
            used_at: null
          })
          .update({
            used_at: trx.fn.now(),
            metadata: trx.raw('metadata || ?', [JSON.stringify({ 
              used: true, 
              used_at: new Date().toISOString() 
            })])
          });

        return updateCount > 0;
      });

    } catch (error) {
      console.error('Error marking token as used:', error);
      return false;
    }
  }

  /**
   * Get reset token history for a user
   * @param userId - The user ID to get history for
   * @param tenantId - Optional tenant ID. If not provided, will get from current user.
   */
  static async getResetHistory(userId: string, tenantId?: string): Promise<PasswordResetToken[]> {
    try {
      let tenant = tenantId;
      if (!tenant) {
        const currentUser = await getCurrentUser();
        tenant = currentUser?.tenant;
      }
      if (!tenant) {
        console.error('Tenant context is required for fetching reset history');
        return [];
      }
      const { knex } = await createTenantKnex(tenant);

      const tokens = await tenantScopedTable(knex, 'password_reset_tokens', tenant)
        .where({
          user_id: userId
        })
        .orderBy('created_at', 'desc')
        .limit(10)
        .select('*');

      return tokens as unknown as PasswordResetToken[];

    } catch (error) {
      console.error('Error fetching reset history:', error);
      return [];
    }
  }

  /**
   * Clean up expired tokens
   * @param trx - Optional transaction to use for cleanup
   * @param tenantId - Optional tenant ID. If not provided, will try to get from current user or context.
   */
  static async cleanupExpiredTokens(trx?: Knex.Transaction, tenantId?: string): Promise<number> {
    try {
      let tenant = tenantId;
      if (!tenant) {
        const currentUser = await getCurrentUser();
        tenant = currentUser?.tenant;
      }
      const { knex, tenant: contextTenant } = await createTenantKnex(tenant);
      tenant = tenant || contextTenant || undefined;

      if (!tenant) {
        return 0;
      }
      const resolvedTenant = tenant;

      // Use provided transaction or create a new one
      const cleanup = async (tx: Knex.Transaction) => {
        // Delete expired tokens for this tenant only (single-shard query)
        const deletedRows = await tenantScopedTable(tx, 'password_reset_tokens', resolvedTenant)
          .where('expires_at', '<', tx.fn.now())
          .del();

        const deletedCount = deletedRows || 0;

        if (deletedCount > 0) {
          console.log(`Cleaned up ${deletedCount} expired password reset tokens for tenant ${tenant}`);
        }

        return deletedCount;
      };

      // If transaction provided, use it; otherwise create a new one with withTransaction
      return trx ? cleanup(trx) : withTransaction(knex, cleanup);

    } catch (error) {
      console.error('Error cleaning up expired tokens:', error);
      return 0;
    }
  }

  /**
   * Use constant-time comparison for token validation
   */
  static secureCompare(a: string, b: string): boolean {
    if (a.length !== b.length) {
      return false;
    }

    let result = 0;
    for (let i = 0; i < a.length; i++) {
      result |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }

    return result === 0;
  }
}
