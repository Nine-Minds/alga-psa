'use server'

import { createTenantKnex, tenantDb, runWithTenant, runAsSystem, createSystemContext, lockClientPortalMutations } from '@alga-psa/db';
import { UserInvitationService, type PreviousUserInvitationReservation } from '../../services/UserInvitationService';
import { getSystemEmailService, TenantEmailService, sendTeamInvitationEmail } from '@alga-psa/email';
import { hasPermission } from '@alga-psa/user-composition/lib/permissions';
import { getInvitationPermissionDenial } from '../../lib/invitationAuthorization';
import { assertMspRoleGrantsWithinActorPermissions } from '@alga-psa/authorization/roleGrantAuthorization';
import { withAuth, type AuthContext } from '@alga-psa/auth';
import { isValidEmail } from '@alga-psa/core';
import { getTenantAppBaseUrl } from '@alga-psa/shared/db/tenantAppBaseUrl';
import { validatePassword } from '@alga-psa/validation';
import type { IUserWithRoles } from '@alga-psa/types';
import { findPendingInvitation } from '@alga-psa/licensing';
import { checkInternalUserLicenseLimit, countPendingInvitationSeats, isInternalUserLicenseLimitRejected, lockInternalUserSeats, lockTenantSeatState } from '../../lib/internalUserLicenseGuard';
import { assertCoManagedSeatAdmission, CoManagedAdmissionError, lockCoManagedSeatScope } from '@alga-psa/licensing';
import { isCoManagedInvitationServed, seatAssignmentOfInvitation, seatInvitationAcceptance } from '../../lib/coManagedInvitationCapability';
import { resolveUserInvitationValidityDays } from '../../lib/userInvitationValidity';

export type UserInvitationErrorCode =
  | 'PERMISSION_DENIED_INVITE'
  | 'TENANT_CONTEXT_REQUIRED'
  | 'EMAIL_NOT_CONFIGURED'
  | 'EMAIL_ALREADY_EXISTS'
  | 'INVALID_EMAIL'
  | 'ROLE_REQUIRED'
  | 'INVALID_ROLE'
  | 'INVITATION_FAILED'
  | 'BASE_URL_NOT_CONFIGURED'
  | 'TOKEN_REQUIRED'
  | 'TOKEN_AND_PASSWORD_REQUIRED'
  | 'PASSWORD_POLICY'
  | 'INVALID_OR_EXPIRED_TOKEN'
  | 'CREATE_USER_FAILED'
  | 'VERIFICATION_FAILED'
  | 'SETUP_FAILED'
  | 'INVITATION_NOT_FOUND'
  | 'REVOKE_FAILED'
  | 'SOLO_PLAN_LIMIT'
  | 'LICENSE_LIMIT_REACHED'
  | 'SEAT_ARRANGEMENT_REFUSED'
  | 'CAPABILITY_UNAVAILABLE'
  | 'CO_MANAGED_SEAT_LIMIT' | 'CO_MANAGED_NOT_ACTIVE' | 'CO_MANAGED_LICENSE_LAPSED'
  | 'CO_MANAGED_INVITATION_INVALID' | 'CO_MANAGED_ALLOCATION_CONFLICT' | 'CO_MANAGED_POOL_LIMIT';

interface SendUserInvitationParams {
  email: string;
  firstName: string;
  lastName: string;
  roleId: string;
}

class UserInvitationError extends Error {
  constructor(message: string, public readonly errorCode: UserInvitationErrorCode) {
    super(message);
    this.name = 'UserInvitationError';
  }
}

function normalizeSendUserInvitationError(
  error: unknown
): { message?: string; errorCode: UserInvitationErrorCode } {
  if (error instanceof CoManagedAdmissionError) {
    return { message: error.message, errorCode: error.code };
  }
  if (error instanceof UserInvitationError) {
    return { message: error.message.trim() || undefined, errorCode: error.errorCode };
  }
  // Seat-limit refusal from UserService.createFromInvitation (same codes the
  // invite-send limit check reports).
  if (error instanceof Error && error.name === 'LicenseLimitError') {
    const code = (error as Error & { code?: unknown }).code;
    if (code === 'SOLO_PLAN_LIMIT' || code === 'LICENSE_LIMIT_REACHED' || code === 'SEAT_ARRANGEMENT_REFUSED') {
      return { message: error.message, errorCode: code };
    }
  }

  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.startsWith('Permission denied:')) {
      return { message, errorCode: 'PERMISSION_DENIED_INVITE' };
    }
    if (message === 'Unauthorized') {
      return { message: 'Permission denied: Cannot invite users', errorCode: 'PERMISSION_DENIED_INVITE' };
    }
    if (message === 'Tenant is required') {
      return { message: 'Tenant context is required', errorCode: 'TENANT_CONTEXT_REQUIRED' };
    }
    if (message.startsWith('Too many attempts.')) {
      return { message, errorCode: 'INVITATION_FAILED' };
    }
    if (message === 'Failed to create invitation') {
      return { errorCode: 'INVITATION_FAILED' };
    }
  }

  return { errorCode: 'INVITATION_FAILED' };
}

/**
 * Send an email invitation to a not-yet-created internal (MSP) team member.
 * Mirrors sendPortalInvitation, but the invitee has no contact row — the
 * user account is created only once they accept and set a password.
 */
export const sendUserInvitation = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  params: SendUserInvitationParams
): Promise<{ success: boolean; invitationId?: string; message?: string; error?: string; errorCode?: UserInvitationErrorCode }> => {
  try {
    const { knex } = await createTenantKnex();

    const denial = await getInvitationPermissionDenial(user, knex);
    if (denial) return { success: false, error: denial, errorCode: 'PERMISSION_DENIED_INVITE' };

    if (!tenant) {
      throw new Error('Tenant is required');
    }

    const normalizedEmail = (params.email || '').trim().toLowerCase();
    if (!normalizedEmail || !isValidEmail(normalizedEmail)) {
      return { success: false, error: 'Please enter a valid email address', errorCode: 'INVALID_EMAIL' };
    }

    if (!params.roleId) {
      return { success: false, error: 'Role is required', errorCode: 'ROLE_REQUIRED' };
    }

    const role = await tenantDb(knex, tenant).table('roles')
      .where({ role_id: params.roleId, msp: true })
      // A capability-owned role (the seat role) is never offered by an ordinary invitation.
      .whereNull('managed_by')
      .first();
    if (!role) {
      return { success: false, error: 'Invalid role selected', errorCode: 'INVALID_ROLE' };
    }

    const existingUser = await tenantDb(knex, tenant).table('users')
      .where({ user_type: 'internal' }).whereRaw('lower(trim(email)) = ?', [normalizedEmail])
      .first();
    if (existingUser) {
      return { success: false, error: 'A user with this email address already exists', errorCode: 'EMAIL_ALREADY_EXISTS' };
    }

    // Config prerequisites first (no DB seat state involved): never reserve a
    // seat for an invitation that cannot be delivered.
    const tenantEmailService = TenantEmailService.getInstance(tenant);
    let emailConfigured = await tenantEmailService.isConfigured();
    if (!emailConfigured) {
      const systemEmailService = await getSystemEmailService();
      emailConfigured = await systemEmailService.isConfigured();
      if (!emailConfigured) {
        const initError = await tenantEmailService.getInitializationError();
        return {
          success: false,
          error: initError ? `Email provider not ready: ${initError}` : 'Email service is disabled or not configured',
          errorCode: 'EMAIL_NOT_CONFIGURED'
        };
      }
    }

    const baseUrl = await getTenantAppBaseUrl(tenant, 'msp', {
      knex,
      canonicalBaseUrl: () =>
        process.env.NEXT_PUBLIC_BASE_URL ||
        process.env.NEXTAUTH_URL ||
        (process.env.HOST ? `https://${process.env.HOST}` : ''),
    });
    if (!baseUrl) {
      return { success: false, error: 'Base URL is not configured for team invitations', errorCode: 'BASE_URL_NOT_CONFIGURED' };
    }

    // How long this invitation lasts (Settings -> Users), read before the
    // transaction opens so the stored expiry and the period the email states
    // come from the same number. One resolver supplies the default and the
    // allowed range for the whole product.
    const tenantSettingsRow = await tenantDb(knex, tenant).table('tenant_settings').first('settings') as
      { settings?: unknown } | undefined;
    const validityDays = resolveUserInvitationValidityDays(tenantSettingsRow?.settings);

    // Same seat-limit enforcement addUser applies to a direct password-based
    // creation — an accepted invitation creates an internal user account just
    // the same, so it must be held to the same limit. Re-checked again at
    // acceptance time in completeUserInvitationSetup, since seats can fill up
    // (or shrink) between the invite being sent and accepted.
    //
    // Other pending invitations reserve seats here: without that, an admin
    // with one seat left could send any number of invites and every invitee
    // past the first would only find out at acceptance, after choosing a
    // password. This invitee's own pending invitation is excluded so a
    // resend never blocks itself.
    //
    // The reservation (pending-invitation count, seat check, invitation row) is
    // ONE transaction under the per-tenant seat lock, so concurrent sends cannot
    // each see a free seat. It commits BEFORE the outbound email: the lock must
    // never be held across a network call. A delivery failure rolls back the
    // reservation only while the exact token this send issued is still unused.
    type SendRejection = { success: false; error?: string; errorCode: UserInvitationErrorCode };
    type Reservation = { rejected: SendRejection } | {
      invitationId: string;
      token: string;
      previousReservation?: PreviousUserInvitationReservation;
    };
    const reservation: Reservation = await knex.transaction(async (trx): Promise<Reservation> => {
      // Lock before counting reserved seats: the count is part of the decision.
      await lockInternalUserSeats(trx, tenant);
      // Again under the lock: an acceptance may have created this account while the send waited,
      // and a new invitation would tell the administrator a role change took effect when it did not.
      const acceptedMeanwhile = await tenantDb(trx, tenant).table('users')
        .where({ user_type: 'internal' }).whereRaw('lower(trim(email)) = ?', [normalizedEmail])
        .first('user_id');
      if (acceptedMeanwhile) {
        return { rejected: { success: false as const, error: 'A user with this email address already exists', errorCode: 'EMAIL_ALREADY_EXISTS' as const } };
      }
      // A seat technician's invitation holds a seat of its arrangement, not one of the MSP's. This
      // flow would count it against the MSP limit and give it a role, so the seat flow keeps it.
      await assertMspRoleGrantsWithinActorPermissions(user.user_id, tenant, trx, [role.role_id]);
      const pending = await findPendingInvitation(trx, tenant, normalizedEmail);
      if (pending?.seatInvitation) {
        return { rejected: { success: false as const, error: 'This email already holds a seat invitation.', errorCode: 'CO_MANAGED_INVITATION_INVALID' as const } };
      }
      const reservedSeats = await countPendingInvitationSeats(trx, tenant, { excludeEmail: normalizedEmail });

      const licenseCheck = await checkInternalUserLicenseLimit(trx, tenant, { reservedSeats, deferCoManaged: true });
      if (isInternalUserLicenseLimitRejected(licenseCheck)) {
        return { rejected: { success: false as const, error: licenseCheck.error, errorCode: licenseCheck.code } };
      }
      if (licenseCheck.coManaged && !await isCoManagedInvitationServed(tenant)) {
        return { rejected: { success: false as const, error: 'This feature is not available.', errorCode: 'CAPABILITY_UNAVAILABLE' as const } };
      }
      if (licenseCheck.coManaged) await assertCoManagedSeatAdmission(trx, tenant, {
        email: normalizedEmail, kind: 'invitation', existingInvitationId: pending?.invitationId,
      });

      const invitationResult = await UserInvitationService.createInvitationWithTransaction(
        { email: normalizedEmail, firstName: params.firstName, lastName: params.lastName, roleId: role.role_id, pendingInvitationId: pending?.invitationId },
        trx,
        validityDays,
        user
      );
      if (!invitationResult.success || !invitationResult.invitationId || !invitationResult.token) {
        throw new UserInvitationError(
          invitationResult.error || 'Team invitation could not be created. Please try again.',
          'INVITATION_FAILED'
        );
      }
      return {
        invitationId: invitationResult.invitationId,
        token: invitationResult.token,
        previousReservation: invitationResult.previousReservation,
      };
    }).catch((error) => {
      console.error('Team invitation transaction failed:', error);
      const normalized = normalizeSendUserInvitationError(error);
      return { rejected: { success: false as const, error: normalized.message, errorCode: normalized.errorCode } };
    });

    if ('rejected' in reservation) return reservation.rejected;

    try {
      // MSP's own name — same "default client" lookup used for portal invitations.
      const scopedDb = tenantDb(knex, tenant);
      const tenantDefaultClientQuery = scopedDb.table('tenant_companies')
        .where({ 'tenant_companies.is_default': true })
        .select('clients.client_name')
        .first();
      scopedDb.tenantJoin(tenantDefaultClientQuery, 'clients', 'clients.client_id', 'tenant_companies.client_id');
      const tenantDefaultClient = await tenantDefaultClientQuery as { client_name: string } | undefined;

      const setupUrl = new URL('/auth/team/setup', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
      setupUrl.searchParams.set('token', reservation.token);
      const inviteLink = setupUrl.toString();

      const invitedByName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username;

      await sendTeamInvitationEmail({
        email: normalizedEmail,
        teamMemberName: `${params.firstName} ${params.lastName}`.trim(),
        tenantName: tenantDefaultClient?.client_name || 'your team',
        roleName: role.role_name,
        invitedByName,
        inviteLink,
        validityDays,
        tenant
      });
    } catch (error) {
      console.error('Team invitation delivery failed:', error);
      try {
        const currentAttempt = { invitation_id: reservation.invitationId, token: reservation.token, used_at: null };
        const previous = reservation.previousReservation;
        if (previous) {
          await knex.transaction(async trx => {
            await lockInternalUserSeats(trx, tenant);
            const invitations = tenantDb(trx, tenant);
            const restored = await invitations.table('user_invitations')
              .where(currentAttempt)
              .update(previous.invitation);
            if (restored === 1 && previous.retiredInvitationIds.length > 0) {
              // Only undo retirements written by this reservation.
              await invitations.table('user_invitations')
                .whereIn('invitation_id', previous.retiredInvitationIds)
                .where('used_at', previous.retiredAt)
                .update({ used_at: null });
            }
          });
        } else {
          await tenantDb(knex, tenant).table('user_invitations').where(currentAttempt).delete();
        }
      } catch (cleanupError) {
        console.error('Failed to roll back team invitation reservation:', cleanupError);
      }
      const normalized = normalizeSendUserInvitationError(error);
      return { success: false, error: normalized.message, errorCode: normalized.errorCode };
    }

    const result = {
      success: true,
      invitationId: reservation.invitationId,
      message: `Invitation sent successfully to ${normalizedEmail}`
    };

    return result;
  } catch (error) {
    console.error('Error sending team invitation:', error);
    const normalized = normalizeSendUserInvitationError(error);
    return { success: false, error: normalized.message, errorCode: normalized.errorCode };
  }
});

/**
 * Verify a team invitation token (public — called from the unauthenticated
 * acceptance page before the invitee has any session).
 */
export async function verifyUserInvitationToken(token: string): Promise<{
  success: boolean;
  invitee?: { email: string; first_name: string; last_name: string; role_name: string | null };
  error?: string;
  errorCode?: UserInvitationErrorCode;
}> {
  try {
    if (!token) {
      return { success: false, error: 'Token is required', errorCode: 'TOKEN_REQUIRED' };
    }

    const verificationResult = await UserInvitationService.verifyToken(token);
    if (!verificationResult.valid || !verificationResult.invitee) {
      return {
        success: false,
        error: verificationResult.error || 'Invalid token',
        errorCode: verificationResult.errorCode || 'INVALID_OR_EXPIRED_TOKEN'
      };
    }

    return { success: true, invitee: verificationResult.invitee };
  } catch (error) {
    console.error('Error verifying team invitation token:', error);
    return { success: false, error: 'Failed to verify token', errorCode: 'VERIFICATION_FAILED' };
  }
}

/**
 * Complete team invitation setup by creating the internal user account with
 * the password the invitee chose.
 */
export async function completeUserInvitationSetup(
  token: string,
  password: string
): Promise<{ success: boolean; userId?: string; username?: string; message?: string; error?: string; errorCode?: UserInvitationErrorCode; messageKey?: string }> {
  try {
    if (!token || !password) {
      return { success: false, error: 'Token and password are required', errorCode: 'TOKEN_AND_PASSWORD_REQUIRED' };
    }

    // Full policy, not just length: this action is reachable without a
    // session, so the accept page's client-side checks are advisory only.
    // There is no session to resolve a locale from either, so the failing rule's
    // key rides along with the English and the page renders it.
    let passwordPolicyKey: string | undefined;
    const passwordPolicyError = validatePassword(password, (key, options) => {
      passwordPolicyKey = key;
      return String(options?.defaultValue ?? '');
    });
    if (passwordPolicyError) {
      return { success: false, error: passwordPolicyError, errorCode: 'PASSWORD_POLICY', messageKey: passwordPolicyKey };
    }

    const verificationResult = await UserInvitationService.verifyToken(token);
    if (!verificationResult.valid || !verificationResult.invitee || !verificationResult.tenant) {
      if (verificationResult.errorCode === 'CAPABILITY_UNAVAILABLE') {
        return { success: false, error: verificationResult.error, errorCode: verificationResult.errorCode };
      }
      return { success: false, error: 'Invalid or expired invitation token', errorCode: 'INVALID_OR_EXPIRED_TOKEN' };
    }

    // verifyToken is only a first, unlocked look: it supplies the tenant and the choice of path.
    // The account is created from the invitation row as locked below, since a resend, revoke or
    // expiry can change it after this read.
    const tenantFromInvitation = verificationResult.tenant;

    // A seat technician's invitation completes through the seat command, which creates the user with
    // the seat role and activates the assignment; this flow would give it a role and count it against
    // the MSP's licence. The capability was checked in verifyToken, with the token's own tenant.
    if (seatAssignmentOfInvitation(verificationResult.invitation?.metadata)) {
      return await completeSeatInvitationSetup(tenantFromInvitation, token, password, verificationResult.invitee.email);
    }

    const result = await runWithTenant(tenantFromInvitation, async () => {
      const { knex, tenant } = await createTenantKnex();
      if (!tenant) {
        return { success: false, error: 'Tenant context is required', errorCode: 'TENANT_CONTEXT_REQUIRED' } as const;
      }

      // The account row is created via runAsSystem (bypassing the
      // permission-gated path addUser uses), and seats can have filled up
      // between the invite being sent and this acceptance, so the limit is
      // re-checked here, not just at invite time.
      //
      // The invitation read, the seat check, the account (+ role) and the
      // invitation consumption (`used_at`) are ONE transaction holding the
      // per-tenant seat lock and the invitation row, so no other seat consumer
      // can slip in, the invitation cannot change underneath it, and the token
      // cannot be spent without the account (or the reverse).
      type AcceptOutcome =
        | { rejected: { success: false; error?: string; errorCode: UserInvitationErrorCode } }
        | { user: { user_id: string }; email: string };
      let outcome: AcceptOutcome;
      try {
        outcome = await runAsSystem('user-invitation-account-creation', async () =>
          knex.transaction(async (trx): Promise<AcceptOutcome> => {
            // Co-managed tenants are admitted by their sponsor-backed allocation
            // inside UserService.createFromInvitation; the capability is gated here.
            const tenantRow = await tenantDb(trx, tenant).table('tenants').first('product_code');
            const coManagedTenant = tenantRow?.product_code === 'co_managed';
            if (coManagedTenant && !await isCoManagedInvitationServed(tenant)) {
              return { rejected: { success: false, error: 'This feature is not available.', errorCode: 'CAPABILITY_UNAVAILABLE' } };
            }

            // LOCK ORDER, shared with UserService, invitation send and co-managed admission:
            // role floor, seat, co-managed rows, then the invitation and its role. Taking the
            // seat lock before the role-floor lock would deadlock with UserService.
            // createFromInvitation takes the first three again, which is a no-op here.
            await lockClientPortalMutations(trx, tenant);
            await lockTenantSeatState(trx, tenant);
            await lockCoManagedSeatScope(trx, tenant);

            const invitation = await UserInvitationService.lockUsableInvitation(trx, tenant, token);
            // A seat invitation never takes this path (see above).
            if (!invitation || seatAssignmentOfInvitation(invitation.metadata)) {
              return { rejected: { success: false, error: 'Invalid or expired invitation token', errorCode: 'INVALID_OR_EXPIRED_TOKEN' } };
            }

            // The invitation's role must still exist — creating the account
            // without it would hand the invitee a working login that can't see
            // anything, while reporting success. Fail instead so the admin
            // re-invites with a current role.
            const invitationRole = invitation.role_id
              ? await tenantDb(trx, tenant).table('roles').where({ role_id: invitation.role_id }).forShare().first()
              : undefined;
            // An invitation minted before ownership existed may still name a capability-owned role.
            if (!invitationRole || !invitationRole.msp || invitationRole.managed_by) {
              return {
                rejected: {
                  success: false,
                  error: 'The role for this invitation no longer exists. Please ask your administrator to send a new invitation.',
                  errorCode: 'INVALID_ROLE'
                }
              };
            }

            const email = invitation.email.trim().toLowerCase();
            const existingUser = await tenantDb(trx, tenant).table('users')
              .where({ user_type: 'internal' }).whereRaw('lower(trim(email)) = ?', [email])
              .first('user_id');
            if (existingUser) {
              return { rejected: { success: false, error: 'A user account already exists for this email address', errorCode: 'CREATE_USER_FAILED' } };
            }

            // Deferred: loading UserService (and its @alga-psa/db BaseService
            // base class) eagerly would pull it into every consumer of this
            // barrel-exported action file, e.g. read-only routes that only
            // need findUserByIdForApi.
            const { UserService } = await import('../../services/UserService');
            const userService = new UserService();
            const systemContext = createSystemContext(tenant);

            const userData = {
              username: email,
              email,
              password,
              first_name: invitation.first_name,
              last_name: invitation.last_name,
              user_type: 'internal',
              is_inactive: false,
              two_factor_enabled: false,
              is_google_user: false,
              // Assigned in this same transaction, so the account and its role
              // land (or fail) together.
              role_ids: [invitationRole.role_id]
            };

            // Admission (co-managed gate or ordinary seat limit), the account and
            // its role run under the per-tenant seat lock in this transaction.
            // Co-managed admission consumes the invitation token itself.
            const { user, coManaged } = await userService.createFromInvitation(userData, systemContext, trx, token);
            if (!coManaged) {
              await tenantDb(trx, tenant).table('user_invitations')
                .where({ email_normalized: invitation.email_normalized, used_at: null })
                .whereNull('invited_user_id')
                .update({ invited_user_id: user.user_id });
              const consumed = await tenantDb(trx, tenant).table('user_invitations')
                .where({ invitation_id: invitation.invitation_id, used_at: null })
                .update({ used_at: trx.fn.now() });
              if (consumed !== 1) throw new UserInvitationError('Invitation already used', 'INVALID_OR_EXPIRED_TOKEN');
            }

            if (!user || !user.user_id) {
              throw new UserInvitationError('Team member account could not be created. Please try again.', 'CREATE_USER_FAILED');
            }
            return { user: { user_id: user.user_id }, email };
          })
        );
      } catch (error) {
        console.error('Error creating team member account:', error);
        const normalized = normalizeSendUserInvitationError(error);
        return { success: false, error: normalized.message, errorCode: normalized.errorCode || 'CREATE_USER_FAILED' } as const;
      }
      if ('rejected' in outcome) return outcome.rejected;
      const newUser = outcome.user;

      try {
        const UserPreferences = await import('@alga-psa/db').then(m => m.UserPreferences);
        await UserPreferences.upsert(knex, {
          user_id: newUser.user_id,
          setting_name: 'has_reset_password',
          setting_value: true,
          updated_at: new Date()
        });
      } catch (prefError) {
        console.warn('Failed to set password reset preference:', prefError);
      }

      await UserInvitationService.cleanupExpiredTokens();

      return {
        success: true,
        userId: newUser.user_id,
        username: outcome.email,
        message: 'Account created successfully'
      } as const;
    });

    return result;
  } catch (error) {
    console.error('Error completing team invitation setup:', error);
    return { success: false, error: 'Failed to complete account setup', errorCode: 'SETUP_FAILED' };
  }
}

/** Seat-kind completion: the same password policy and token handling as above, the seat command for the account. */
async function completeSeatInvitationSetup(tenant: string, token: string, password: string, email: string) {
  try {
    return await runWithTenant(tenant, async () => {
      const { knex } = await createTenantKnex();
      const answer = await seatInvitationAcceptance().delegate(tenant, (seat) => seat.acceptSeatInvitation(knex, { token, password }));
      // No provider, or the seat shape no longer serves the sponsor: the same refusal verifyToken gives.
      if (!answer.handled) {
        return { success: false, error: 'This feature is not available.', errorCode: 'CAPABILITY_UNAVAILABLE' as const };
      }
      if ('refused' in answer) {
        const { code, message } = answer.refused;
        const errorCode: UserInvitationErrorCode =
          code === 'INVITATION_NOT_FOUND' || code === 'INVITATION_EXPIRED' || code === 'INVITATION_REVOKED' || code === 'INVALID_ACCEPTANCE'
            ? 'INVALID_OR_EXPIRED_TOKEN'
            : code === 'EMAIL_IN_USE' ? 'CREATE_USER_FAILED'
              : code === 'ENTITLEMENT_LAPSED' ? 'CO_MANAGED_LICENSE_LAPSED'
                : 'CO_MANAGED_NOT_ACTIVE';
        return { success: false, error: errorCode === 'INVALID_OR_EXPIRED_TOKEN' ? 'Invalid or expired invitation token' : message, errorCode } as const;
      }
      const accepted = answer.accepted;
      if (accepted.created) {
        try {
          const UserPreferences = await import('@alga-psa/db').then((m) => m.UserPreferences);
          await UserPreferences.upsert(knex, { user_id: accepted.user_id, setting_name: 'has_reset_password', setting_value: true, updated_at: new Date() });
        } catch (prefError) {
          console.warn('Failed to set password reset preference:', prefError);
        }
      }
      return { success: true, userId: accepted.user_id, username: email, message: 'Account created successfully' } as const;
    });
  } catch (error) {
    console.error('Error completing seat invitation setup:', error);
    return { success: false, error: 'Failed to complete account setup', errorCode: 'SETUP_FAILED' as const };
  }
}

/**
 * Get invitation history for the current tenant (Settings > Users list).
 */
export const getUserInvitations = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext
): Promise<Array<{ invitation_id: string; email: string; first_name: string; last_name: string; created_at: string; expires_at: string; used_at?: string; status: 'pending' | 'expired' | 'used' | 'revoked' }>> => {
  try {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'user', 'read', knex)) {
      return [];
    }

    const invitations = await UserInvitationService.getInvitationHistory();

    return invitations.map(invitation => {
      let status: 'pending' | 'expired' | 'used' | 'revoked' = 'pending';
      if (invitation.used_at) {
        status = invitation.metadata?.revoked ? 'revoked' : 'used';
      } else if (new Date(invitation.expires_at) < new Date()) {
        status = 'expired';
      }

      return {
        invitation_id: invitation.invitation_id,
        email: invitation.email,
        first_name: invitation.first_name,
        last_name: invitation.last_name,
        created_at: invitation.created_at.toISOString(),
        expires_at: invitation.expires_at.toISOString(),
        used_at: invitation.used_at?.toISOString(),
        status
      };
    });
  } catch (error) {
    console.error('Error fetching team invitations:', error);
    return [];
  }
});

/**
 * Revoke a pending team invitation.
 */
export const revokeUserInvitation = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  invitationId: string
): Promise<{ success: boolean; error?: string; errorCode?: UserInvitationErrorCode }> => {
  try {
    const { knex } = await createTenantKnex();
    if (!await hasPermission(user, 'user', 'invite', knex)) {
      return { success: false, error: 'Permission denied: Cannot revoke team invitations', errorCode: 'PERMISSION_DENIED_INVITE' };
    }

    const revoked = await UserInvitationService.revokeInvitation(invitationId);
    if (!revoked) {
      return { success: false, error: 'Invitation not found or already used', errorCode: 'INVITATION_NOT_FOUND' };
    }

    return { success: true };
  } catch (error) {
    console.error('Error revoking team invitation:', error);
    return { success: false, errorCode: 'REVOKE_FAILED' };
  }
});
