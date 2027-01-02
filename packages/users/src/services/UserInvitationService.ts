import { createTenantKnex, tenantDb, requireTenantId, withTransaction } from '@alga-psa/db';
import type { IUser } from '@alga-psa/types';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { checkPortalInvitationLimit, formatRateLimitError } from '@alga-psa/auth';
import crypto from 'crypto';
import { Knex } from 'knex';
import { isCoManagedInvitationServed, isCoManagedSeatInvitationServed, seatAssignmentOfInvitation } from '../lib/coManagedInvitationCapability';

export interface UserInvitation {
  invitation_id: string;
  email: string;
  first_name: string;
  last_name: string;
  role_id: string | null;
  token: string;
  expires_at: Date;
  created_at: Date;
  used_at?: Date;
  metadata: Record<string, any>;
}

interface UserInvitationVerificationRow extends UserInvitation {
  tenant: string;
  role_name?: string | null;
}

export interface PreviousUserInvitationReservation {
  invitation: {
    email: string;
    email_normalized: string;
    first_name: string;
    last_name: string;
    role_id: string | null;
    token: string;
    metadata: string;
    expires_at: string;
  };
  retiredInvitationIds: string[];
  retiredAt: string;
}

export interface UserTokenVerificationResult {
  valid: boolean;
  tenant?: string;
  invitee?: {
    email: string;
    first_name: string;
    last_name: string;
    role_id: string | null;
    role_name: string | null;
  };
  invitation?: UserInvitation;
  error?: string;
  errorCode?: 'INVALID_OR_EXPIRED_TOKEN' | 'VERIFICATION_FAILED' | 'CAPABILITY_UNAVAILABLE';
}

const USER_INVITATION_TENANT_DISCOVERY = 'tenant-discovery';

/**
 * Email-invitation flow for internal (MSP) team members, mirroring
 * PortalInvitationService but targeting a not-yet-created `users` row
 * (email/first_name/last_name/role_id instead of a contact_id).
 */
export class UserInvitationService {
  static generateSecureToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Create a new team invitation within a transaction.
   *
   * `validityDays` is the tenant's resolved setting (see
   * `../lib/userInvitationValidity`), and the expiry is computed in the
   * database (`now() + make_interval`) to avoid timezone/DST drift. A resend
   * rotates the pending invitation's token and resets its expiry to the full
   * period, so the window the new email states is the window the row holds.
   */
  static async createInvitationWithTransaction(
    params: { email: string; firstName: string; lastName: string; roleId: string; pendingInvitationId?: string },
    trx: Knex.Transaction,
    validityDays: number,
    user: IUser
  ): Promise<{
    success: boolean;
    invitationId?: string;
    token?: string;
    previousReservation?: PreviousUserInvitationReservation;
    error?: string;
  }> {
    try {
      const tenant = await requireTenantId(trx);

      const rateLimitResult = await checkPortalInvitationLimit(`internal:${user.user_id}`);
      if (!rateLimitResult.success) {
        const errorMessage = await formatRateLimitError(rateLimitResult.msBeforeNext);
        return { success: false, error: errorMessage };
      }

      const token = this.generateSecureToken();
      const normalizedEmail = params.email.trim().toLowerCase();
      const expiresAt = trx.raw('now() + make_interval(days => ?)', [validityDays]);

      // Reuse an existing active invitation for the same email to allow
      // resending without erroring. Lock the row because revocation does not take the seat lock.
      const grant = { granted_by: user.user_id, role_id: params.roleId };
      const existingInvitation = params.pendingInvitationId ? await tenantDb(trx, tenant).table('user_invitations')
        .where({ invitation_id: params.pendingInvitationId, email_normalized: normalizedEmail, used_at: null })
        .where('expires_at', '>', trx.fn.now())
        // Preserve database precision for the rollback, including fractional timestamps.
        .select('*', trx.raw('expires_at::text as previous_expiry, metadata::text as previous_metadata, now()::text as retired_at'))
        .forUpdate().first() : undefined;

      // If revocation won the row lock, issue a new reservation and leave the revoked row intact.
      if (existingInvitation) {
        if (existingInvitation.metadata?.co_managed_initial_admin || seatAssignmentOfInvitation(existingInvitation.metadata)) {
          return { success: false, error: 'This invitation must be managed through co-management.' };
        }
        // Refresh the pending invitation on resend: the email is rendered
        // from the latest params, so persist the same name/role for the
        // account created at acceptance, and restart the full validity window
        // the email promises.
        await tenantDb(trx, tenant).table('user_invitations')
          .where({ invitation_id: existingInvitation.invitation_id, used_at: null })
          .update({
            email: normalizedEmail,
            email_normalized: normalizedEmail,
            first_name: params.firstName,
            last_name: params.lastName,
            role_id: params.roleId,
            token,
            metadata: { ...existingInvitation.metadata, role_grant: grant },
            expires_at: expiresAt
          });

        // A legacy address can have several pending rows. Keep the refreshed
        // reservation and invalidate older ordinary invitations for that identity.
        const retiredInvitations = await tenantDb(trx, tenant).table('user_invitations')
          .where({ email_normalized: normalizedEmail, used_at: null })
          .whereNot('invitation_id', existingInvitation.invitation_id)
          .where('expires_at', '>', trx.fn.now())
          .whereRaw("metadata->>'co_managed_seat_assignment_id' IS NULL AND metadata->>'co_managed_initial_admin' IS NULL")
          .update({ used_at: existingInvitation.retired_at })
          .returning('invitation_id');

        return {
          success: true,
          invitationId: existingInvitation.invitation_id,
          token,
          previousReservation: {
            invitation: {
              email: existingInvitation.email,
              email_normalized: existingInvitation.email_normalized,
              first_name: existingInvitation.first_name,
              last_name: existingInvitation.last_name,
              role_id: existingInvitation.role_id,
              token: existingInvitation.token,
              metadata: existingInvitation.previous_metadata,
              expires_at: existingInvitation.previous_expiry,
            },
            retiredInvitationIds: retiredInvitations.map(row => row.invitation_id),
            retiredAt: existingInvitation.retired_at,
          },
        };
      }

      const existingInternalUser = await tenantDb(trx, tenant).table('users')
        .where({ user_type: 'internal' }).whereRaw('lower(trim(email)) = ?', [normalizedEmail])
        .first('user_id');

      const [invitation] = await tenantDb(trx, tenant).table('user_invitations')
        .insert({
          tenant,
          email: normalizedEmail,
          email_normalized: normalizedEmail,
          invited_user_id: existingInternalUser?.user_id ?? null,
          first_name: params.firstName,
          last_name: params.lastName,
          role_id: params.roleId,
          token,
          // Use DB time for expiration: now() + the tenant's validity
          expires_at: expiresAt,
          metadata: {
            created_by: user.user_id,
            role_grant: grant,
            invited_by_name: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username
          }
        })
        .returning(['invitation_id', 'token']);

      return {
        success: true,
        invitationId: invitation.invitation_id,
        token: invitation.token
      };
    } catch (error) {
      console.error('Error creating team invitation:', error);
      return { success: false, error: 'Failed to create invitation' };
    }
  }

  /**
   * The unused, unexpired invitation for `token`, row-locked until `trx` ends.
   * Acceptance creates the account from this row, never from an earlier read.
   * `clock_timestamp()`, not `now()`: `now()` is fixed at transaction start, so
   * an invitation that expired during a lock wait would still pass.
   */
  static async lockUsableInvitation(
    trx: Knex.Transaction,
    tenant: string,
    token: string
  ): Promise<(UserInvitation & { email_normalized: string }) | undefined> {
    return await tenantDb(trx, tenant).table('user_invitations')
      .where({ token, used_at: null })
      .where('expires_at', '>', trx.raw('clock_timestamp()'))
      .forUpdate()
      .first('*') as (UserInvitation & { email_normalized: string }) | undefined;
  }

  /**
   * Verify a team invitation token. Discovers the owning tenant from the
   * token itself, same as portal invitations.
   */
  static async verifyToken(token: string): Promise<UserTokenVerificationResult> {
    try {
      const { knex } = await createTenantKnex();

      return await withTransaction(knex, async (trx) => {
        // Discover the product in the same statement as the trusted tenant so
        // ordinary PSA verification keeps its existing query budget.
        const tokenInfo = await tenantDb(trx, USER_INVITATION_TENANT_DISCOVERY)
          .unscoped('user_invitations', 'tenant discovery from user invitation token')
          .where({ token, used_at: null })
          .where('expires_at', '>', trx.fn.now())
          .select('tenant', trx.raw('(SELECT product_code FROM tenants WHERE tenants.tenant = user_invitations.tenant) AS product_code'))
          .first();

        if (!tokenInfo) {
          return {
            valid: false,
            error: 'Invalid or expired invitation token',
            errorCode: 'INVALID_OR_EXPIRED_TOKEN' as const
          };
        }

        const tokenTenant = tokenInfo.tenant;

        // Verification is the browser's first invitation entry point. Gate it
        // before exposing invitee details or mutating any invitation rows; both
        // verification and password completion pass through this boundary.
        if (tokenInfo.product_code === 'co_managed' && !await isCoManagedInvitationServed(tokenTenant)) {
          return { valid: false, error: 'This feature is not available.', errorCode: 'CAPABILITY_UNAVAILABLE' };
        }

        // Clean up expired tokens for this tenant (single-shard query)
        await tenantDb(trx, tokenTenant).table('user_invitations')
          .where('expires_at', '<', trx.fn.now())
          .del();

        const scopedDb = tenantDb(trx, tokenTenant);
        const invitationQuery = scopedDb.table('user_invitations as ui');
        scopedDb.tenantJoin(invitationQuery, 'roles as r', 'ui.role_id', 'r.role_id', { type: 'left' });

        const invitation = await invitationQuery
          .where({ 'ui.token': token, 'ui.used_at': null })
          .where('ui.expires_at', '>', trx.fn.now())
          .select('ui.*', 'r.role_name')
          .first() as UserInvitationVerificationRow | undefined;

        if (!invitation) {
          return {
            valid: false,
            error: 'Invalid or expired invitation token',
            errorCode: 'INVALID_OR_EXPIRED_TOKEN' as const
          };
        }

        // A seat invitation is the seat shape's: it closes with `co-managed-seat`, before the invitee's
        // details are exposed, exactly where the co-managed product check above closes for workspaces.
        if (seatAssignmentOfInvitation(invitation.metadata) && !await isCoManagedSeatInvitationServed(tokenTenant)) {
          return { valid: false, error: 'This feature is not available.', errorCode: 'CAPABILITY_UNAVAILABLE' };
        }

        return {
          valid: true,
          tenant: invitation.tenant,
          invitee: {
            email: invitation.email,
            first_name: invitation.first_name,
            last_name: invitation.last_name,
            role_id: invitation.role_id,
            role_name: invitation.role_name ?? null
          },
          invitation: {
            invitation_id: invitation.invitation_id,
            email: invitation.email,
            first_name: invitation.first_name,
            last_name: invitation.last_name,
            role_id: invitation.role_id,
            token: invitation.token,
            expires_at: invitation.expires_at,
            created_at: invitation.created_at,
            used_at: invitation.used_at,
            metadata: invitation.metadata
          }
        };
      });
    } catch (error) {
      console.error('Error verifying team invitation token:', error);
      return {
        valid: false,
        error: 'Failed to verify token',
        errorCode: 'VERIFICATION_FAILED'
      };
    }
  }

  static async markTokenAsUsed(token: string): Promise<boolean> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(knex);

      return await withTransaction(knex, async (trx) => {
        const updateCount = await tenantDb(trx, tenant).table('user_invitations')
          .where({ token, used_at: null })
          .update({ used_at: trx.fn.now() });

        return updateCount > 0;
      });
    } catch (error) {
      console.error('Error marking team invitation token as used:', error);
      return false;
    }
  }

  static async getInvitationHistory(): Promise<UserInvitation[]> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(knex);

      return await tenantDb(knex, tenant).table('user_invitations')
        .orderBy('created_at', 'desc')
        .select('*') as UserInvitation[];
    } catch (error) {
      console.error('Error fetching team invitation history:', error);
      return [];
    }
  }

  static async revokeInvitation(invitationId: string): Promise<boolean> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(knex);

      const updateCount = await tenantDb(knex, tenant).table('user_invitations')
        .where({ invitation_id: invitationId, used_at: null })
        .update({
          used_at: knex.fn.now(),
          metadata: knex.raw('metadata || ?', [JSON.stringify({ revoked: true, revoked_at: new Date().toISOString() })])
        });

      return updateCount > 0;
    } catch (error) {
      console.error('Error revoking team invitation:', error);
      return false;
    }
  }

  static async cleanupExpiredTokens(trx?: Knex.Transaction): Promise<number> {
    try {
      const { knex } = await createTenantKnex();
      const tenant = await requireTenantId(trx ?? knex);

      const cleanup = async (tx: Knex.Transaction) => {
        const deletedRows = await tenantDb(tx, tenant).table('user_invitations')
          .where('expires_at', '<', tx.fn.now())
          .del();

        return deletedRows || 0;
      };

      return await (trx ? cleanup(trx) : withTransaction(knex, cleanup));
    } catch (error) {
      console.error('Error cleaning up expired team invitation tokens:', error);
      return 0;
    }
  }
}
