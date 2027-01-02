"use server";
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

import logger from '@alga-psa/core/logger';
import { isValidEmail } from '@alga-psa/validation';

import { getAuthEmailRegistry } from '../lib/emailRegistry';
import { buildPasswordResetLink } from '../lib/portalDomain';
import { resolvePasswordResetOrigin } from '../lib/resetLinkOrigin';
import { getTenantAppBaseUrl } from '@alga-psa/shared/db/tenantAppBaseUrl';
import { consumeMailboxBudget, type MailboxBudgetLimited } from '../lib/security/resetBudget';
import { getActiveClientPortalDomainForTenant } from '../lib/portalDomainTenant';
import {
  resolveResetSubjects,
  resolveResetSubjectFromToken,
  redeemResetToken,
  type ResolvedResetSubject,
} from '../lib/passwordReset';
import { PasswordResetService } from '../services/PasswordResetService';

export async function getAccountInfoFromToken(token: string, portal: string) {
  try {
    const { t } = await getServerTranslation(undefined, 'client-portal');
    const resolved = await resolveResetSubjectFromToken(token);
    if (!resolved) {
      return null;
    }
    const { subject, user } = resolved;

    return {
      name: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username || t('auth.registration.user'),
      email: subject.email,
      username: user.username || subject.email,
      accountType: portal === 'client' ? t('auth.registration.clientPortalUser') : t('auth.registration.mspUser')
    };
  } catch (error) {
    logger.error('Error getting account info from token:', error);
    return null;
  }
}

export async function setNewPassword(password: string, token: string): Promise<boolean> {
  if (!token) {
    return false;
  }
  // Single use, and written only to the user the token itself names.
  const redeemed = await redeemResetToken(token, password);
  if (!redeemed) {
    logger.error('Refusing password set: reset token is invalid, spent, or refused by login policy');
  }
  return redeemed;
}

export interface RecoverPasswordOptions {
  /** Vanity client-portal host the request arrived on. */
  portalDomain?: string;
  /** Public organization slug (scoped MSP sign-in). */
  tenantSlug?: string;
}

/**
 * Public result of a password-reset request. `accepted` is the single generic
 * outcome for every case except a spent per-mailbox budget (unknown address,
 * invalid format, no matching user, SSO-gated, send failure, error).
 * `rate_limited` depends only on the budget for that address, which is charged
 * before any lookup.
 */
export type RecoverPasswordResult = { status: 'accepted' } | MailboxBudgetLimited;

const ACCEPTED: RecoverPasswordResult = { status: 'accepted' };

export async function recoverPassword(
  email: string,
  portal: 'msp' | 'client' = 'msp',
  options: RecoverPasswordOptions | string = {}
): Promise<RecoverPasswordResult> {
  // A bare string is the portal domain (the form existing callers use).
  const { portalDomain, tenantSlug }: RecoverPasswordOptions =
    typeof options === 'string' ? { portalDomain: options } : options ?? {};
  // Normalize the address once; validation, lookup, token payload, recipient,
  // and logging all share this value.
  const normalizedEmail = email.trim().toLowerCase();
  // For MSP portal, look for 'internal' users; for client portal, look for 'client' users
  const userType = portal === 'msp' ? 'internal' : 'client';

  // Every outcome below except a spent budget resolves to the same generic accepted value: an
  // unauthenticated requester must never learn whether an account exists, how
  // many organizations it spans, or whether delivery succeeded.

  // Invalid format is indistinguishable from an unknown address: finish with
  // the generic success result without a lookup or send attempt.
  if (!isValidEmail(normalizedEmail)) {
    logger.debug('Password recovery skipped: invalid email format', { portal, userType });
    return { ...ACCEPTED };
  }

  try {
    // One budget per mailbox per request, shared with tenant discovery, spent
    // before any lookup and independent of whether an account exists. A request
    // that fans out to several tenants still costs one.
    const limited = await consumeMailboxBudget(normalizedEmail);
    if (limited) {
      logger.info('Password recovery skipped: rate limited', { portal, userType });
      return limited;
    }

    logger.debug('Resolving password reset subjects', { portal, userType });
    const subjects = await resolveResetSubjects(normalizedEmail, userType, { portalDomain, tenantSlug });
    if (subjects.length === 0) {
      logger.debug('Password recovery skipped: no active matching user', { portal, userType });
      return { ...ACCEPTED };
    }

    // Each subject is answered for by its own tenant, independently: a refusal or
    // failure for one never suppresses the others.
    for (const resolved of subjects) {
      await sendResetForSubject(resolved, { portal, portalDomain, onlySubject: subjects.length === 1 });
    }
    return { ...ACCEPTED };
  } catch (error) {
    // Resolution failures resolve to the same public success value. Operators
    // observe failures through structured application logs.
    logger.error('password_recovery_send_failed', {
      portal,
      userType,
      error: error instanceof Error ? error.message : String(error)
    });
    return { ...ACCEPTED };
  }
}

async function sendResetForSubject(
  { subject, user }: ResolvedResetSubject,
  context: { portal: 'msp' | 'client'; portalDomain?: string; onlySubject: boolean }
): Promise<void> {
  const { portal } = context;
  const userType = subject.user_type;
  try {
    // Tenant login policy: with SSO required, internal non-break-glass users get no
    // reset email. Same generic success result as an unknown address.
    const { isPasswordResetPermitted } = await import('../lib/passwordLoginGate');
    if (!(await isPasswordResetPermitted(user, 'password_reset_request'))) {
      logger.debug('Password recovery skipped: SSO is required for this user', { portal, userType });
      return;
    }

    // Provider readiness is decided by the send path, not by an environment
    // flag here. An enabled tenant SMTP/Resend/Microsoft provider therefore
    // works even when system email is disabled or unconfigured; the system
    // fallback remains controlled by SystemEmailProviderFactory (which uses
    // resolveSystemEmailState).
    //
    // The resolved reset subject supplies the tenant. Request hints can narrow
    // subject discovery, while origins come from verified domains or trusted configuration.
    const resetOrigin = portal === 'msp'
      ? await getTenantAppBaseUrl(subject.tenant, 'msp', {
        canonicalBaseUrl: () => resolvePasswordResetOrigin() ?? '',
      })
      : resolvePasswordResetOrigin();
    if (!resetOrigin) {
      logger.error('password_recovery_send_refused', {
        portal,
        userType,
        tenant: subject.tenant,
        error:
          'No trusted public origin configured for password-reset links. ' +
          'Set NEXT_PUBLIC_BASE_URL (or NEXTAUTH_URL, or HOST) to the public ' +
          'application URL; the reset email was not sent.'
      });
      return;
    }

    // Hashed at rest, bound to this subject's tenant and user, single use, 1h.
    const recoverToken = await PasswordResetService.issueToken(subject);
    if (!recoverToken) {
      logger.debug('Password recovery skipped: subject no longer matches an active user', { portal, userType });
      return;
    }

    // The set-password page is branded by the portal domain in the link: this
    // tenant's own domain when it has one (so a fan-out email names its sender's
    // portal), otherwise the requested host when it is the only candidate.
    const ownDomain = portal === 'client'
      ? await getActiveClientPortalDomainForTenant(subject.tenant, context.portalDomain)
      : null;
    const linkDomain = ownDomain ?? (context.onlySubject ? context.portalDomain : undefined);

    const resetLink = buildPasswordResetLink(
      resetOrigin,
      recoverToken,
      portal,
      linkDomain
    );

    const { t } = await getServerTranslation(undefined, 'client-portal');
    // Use the proper sendPasswordResetEmail function which respects language hierarchy
    await getAuthEmailRegistry().sendPasswordResetEmail({
      email: subject.email,
      userName: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.username || subject.email,
      resetLink,
      expirationTime: t('auth.registration.resetExpiration'),
      tenant: subject.tenant,
      supportEmail: 'support@algapsa.com',
      clientName: 'AlgaPSA'
    });

    logger.info('Password recovery email sent successfully', {
      portal,
      userType,
      tenant: subject.tenant,
      email: subject.email
    });
  } catch (error) {
    // Token, link and send failures stay out of the public result. Operators
    // observe them through structured logs and the Email Log. The token and
    // reset URL are never logged.
    logger.error('password_recovery_send_failed', {
      portal,
      userType,
      tenant: subject.tenant,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}
