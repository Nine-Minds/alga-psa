import { sanitizeAuthenticatedUser } from '@alga-psa/types';
import type { AuthenticatedUserWithRoles } from '@alga-psa/types';
import { getUserWithRoles, getUserWithRolesByEmail, createTenantKnex, noteTenantProductCode } from '@alga-psa/db';
import { getApiKeyUserOverride } from './apiKeyUserContext';
import { getAuthRenderScope } from './authRenderScope';
import { getSession, getSessionWithRevocationCheck, logSessionRejection } from './getSession';
import logger from '@alga-psa/core/logger';
import type { Session } from 'next-auth';
// Note: Avatar URLs are NOT fetched here to avoid circular dependency with @alga-psa/documents.
// If avatar URL is needed, use getUserAvatarUrl from @alga-psa/documents separately.

/**
 * Deactivation (by an administrator or by SCIM) must deny access on the next
 * request, not merely at the next sign-in, so an inactive user resolves to no
 * caller at all.
 */
function activeUserOrNull(user: AuthenticatedUserWithRoles | null): AuthenticatedUserWithRoles | null {
  if (!user) {
    return null;
  }

  if (user.is_inactive) {
    logger.warn(`Rejecting request from inactive user ${user.user_id}`);
    return null;
  }

  return sanitizeAuthenticatedUser(user);
}

type SessionResolver = () => Promise<Session | null>;

async function resolveCurrentUser(
  resolveSession: SessionResolver
): Promise<AuthenticatedUserWithRoles | null> {
  try {
    // API-key routes establish the caller's identity explicitly (see
    // apiKeyUserContext); it takes precedence over any ambient session.
    const apiKeyUser = getApiKeyUserOverride();
    if (apiKeyUser) {
      return sanitizeAuthenticatedUser(apiKeyUser);
    }

    const session = await resolveSession();

    if (!session?.user) {
      return null;
    }

    // Use the user ID from the session if available (most reliable)
    const sessionUser = session.user as any;
    if (sessionUser.id && sessionUser.tenant) {
      // The session already says which product this tenant is on. Hand it to write
      // admission so a plain PSA request never pays a `tenants` read for it.
      noteTenantProductCode(sessionUser.tenant, sessionUser.product_code);
      const userWithRoles = await getUserWithRoles(
        sessionUser.id,
        sessionUser.tenant
      );

      if (!userWithRoles) await logSessionRejection('user_missing');

      return activeUserOrNull(userWithRoles);
    }

    // Fallback paths should fail in production for security
    if (process.env.NODE_ENV === 'production') {
      logger.error('Session missing user ID or tenant - cannot safely retrieve user in production');
      return null;
    }

    // Development-only fallbacks with warnings
    if (!session.user.email) {
      return null;
    }

    logger.warn(`DEVELOPMENT ONLY: Falling back to email lookup for: ${session.user.email} - this is unsafe in production`);

    // Get tenant from session if available, otherwise fall back to context
    let tenant = sessionUser.tenant;
    if (!tenant) {
      const { tenant: contextTenant } = await createTenantKnex();
      tenant = contextTenant;
    }
    if (!tenant) {
      logger.error('No tenant context available for email-based lookup');
      return null;
    }

    // If we have user type in session, use it for more accurate lookup
    if (sessionUser.user_type && session.user?.email) {
      const userWithRoles = await getUserWithRolesByEmail(
        session.user.email,
        tenant,
        sessionUser.user_type
      );

      return activeUserOrNull(userWithRoles);
    }

    // Last resort: email-only lookup (development only)
    if (!session.user?.email) {
      logger.error('Session user email is missing');
      return null;
    }

    logger.warn(`DEVELOPMENT ONLY: Email-only lookup for: ${session.user.email} in tenant: ${tenant}`);

    const userWithRoles = await getUserWithRolesByEmail(
      session.user.email,
      tenant,
      undefined
    );

    return activeUserOrNull(userWithRoles);
  } catch (error) {
    logger.error('Failed to get current user:', error);
    // Preserve the original error and stack trace
    throw error;
  }
}

/** Internal request context. The public user-query action applies the response projection. */
export async function getCurrentUser(): Promise<AuthenticatedUserWithRoles | null> {
  const apiKeyUser = getApiKeyUserOverride();
  if (apiKeyUser) {
    return sanitizeAuthenticatedUser(apiKeyUser);
  }
  const scope = getAuthRenderScope();
  if (scope) {
    if (scope.currentUserWithRevocation) return scope.currentUserWithRevocation;
    if (scope.currentUser) return scope.currentUser;
    const pending = resolveCurrentUser(getSession);
    scope.currentUser = pending;
    pending.catch(() => {
      if (scope.currentUser === pending) scope.currentUser = undefined;
    });
    return pending;
  }
  return resolveCurrentUser(getSession);
}

/**
 * Resolves the current user through the full-auth-first session path.
 *
 * Authorization boundaries use this helper so an edge-decoded JWT is never
 * their first source of authority. The full auth callback and the shared
 * session gate both reject revoked or untracked sessions; the latter also
 * protects the development-only edge fallback.
 */
export async function getCurrentUserWithRevocationCheck(): Promise<AuthenticatedUserWithRoles | null> {
  const apiKeyUser = getApiKeyUserOverride();
  if (apiKeyUser) {
    return sanitizeAuthenticatedUser(apiKeyUser);
  }
  const scope = getAuthRenderScope();
  if (scope) {
    if (scope.currentUserWithRevocation) return scope.currentUserWithRevocation;
    const pending = resolveCurrentUser(getSessionWithRevocationCheck);
    scope.currentUserWithRevocation = pending;
    pending.catch(() => {
      if (scope.currentUserWithRevocation === pending) scope.currentUserWithRevocation = undefined;
    });
    return pending;
  }
  return resolveCurrentUser(getSessionWithRevocationCheck);
}
