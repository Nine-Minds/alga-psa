/**
 * @alga-psa/auth
 *
 * Authentication module for AlgaPSA.
 * Provides session management, JWT encoding, and auth utilities.
 */

// Session utilities
export {
  getSessionMaxAge,
  getSessionCookieName,
  getSessionCookieConfig,
  getNextAuthSecret,
  getNextAuthSecretSync,
  encodePortalSessionToken,
  buildSessionCookie,
  clearCachedSecret
} from './lib/session';
export { getSession, getSessionWithRevocationCheck } from './lib/getSession';
export { assertInteractiveUser, assertActiveInternalUser } from './lib/assertInteractiveUser';

// Type exports
export type { PortalSessionTokenPayload } from './lib/session';
export {
  issuePortalDomainOtt,
  consumePortalDomainOtt,
  pruneExpiredPortalDomainOtts,
  __setPortalDomainOttConnectionFactoryForTests,
  __resetPortalDomainOttTestState
} from './lib/PortalDomainSessionToken';
export type {
  PortalDomainSessionOtt,
  PortalDomainSessionOttMetadata,
  IssuePortalDomainOttParams,
  IssuePortalDomainOttResult,
  ConsumePortalDomainOttParams,
  ConsumePortalDomainOttResult
} from './lib/PortalDomainSessionToken';

// Session minting shared by direct sign-in and the custom-domain handoff
export {
  mintSessionToken,
  loadSessionUser,
  applySubscriptionClaims,
} from './lib/sessionTokenMinting';
export type { SessionUser, SessionDeviceInfo, MintSessionTokenParams } from './lib/sessionTokenMinting';

// Permission utilities
export {
  hasPermission,
  checkMultiplePermissions
} from './lib/rbac';
export type { PermissionCheck, PermissionResult } from './lib/rbac';

export { checkClientPortalRoleScope, CLIENT_ONLY_ROLE_FILTER } from './lib/clientPortalRoleScope';
export type { ClientPortalRoleScopeError } from './lib/clientPortalRoleScope';

export * from './lib/errors';

// API auth helpers
export {
  getAuthenticatedUser,
  requireAuthentication,
  checkPermission,
  requirePermission,
  createErrorResponse,
  createSuccessResponse
} from './lib/apiAuth';

// Device/session security helpers
export { getClientIp } from './lib/ipAddress';
export { generateDeviceFingerprint, getDeviceInfo } from './lib/deviceFingerprint';
export { getLocationFromIp } from './lib/geolocation';
export { isTwoFactorEnabled, verifyTwoFactorCode } from './lib/twoFactorHelpers';
export { verifyAuthenticator } from './lib/authenticator/authenticator';

// NextAuth config
export { getAuthOptions } from './lib/nextAuthOptions';

// Current user helper
export {
  getCurrentUser,
  getCurrentUserWithRevocationCheck
} from './lib/getCurrentUser';
export { registerAuthRenderScope } from './lib/authRenderScope';
export { runWithApiKeyUser, getApiKeyUserOverride } from './lib/apiKeyUserContext';

// Deletion pre-check (auth-guarded validation)
export { preCheckDeletion } from './lib/preCheckDeletion';
export { useDeletionValidation } from './hooks/useDeletionValidation';

// Server action wrappers (boundary-layer auth + tenant context)
export {
  withAuth,
  withOptionalAuth,
  withAuthCheck,
  AuthenticationError
} from './lib/withAuth';
export type { AuthContext, WithAuthOptions } from './lib/withAuth';

// Localization boundary for action errors — for actions that return outside withAuth.
export { createMessageTranslator, localizeActionError } from './lib/localizeActionError';

// UI components (used by Next.js route shims)
export { AppSessionProvider } from './components/AppSessionProvider';
export { default as Alert } from './components/Alert';
export { default as ClientLoginForm } from './components/ClientLoginForm';
export { default as ClientPortalSignIn } from './components/ClientPortalSignIn';
export { default as ClientPortalSsoFailureNotice } from './components/ClientPortalSsoFailureNotice';
export { default as MspLoginForm } from './components/MspLoginForm';
export { default as MspSignIn } from './components/MspSignIn';
export { default as PortalSessionHandoff } from './components/PortalSessionHandoff';
export { default as PortalSwitchPrompt } from './components/PortalSwitchPrompt';
export { default as RegisterForm } from './components/RegisterForm';
export { default as SignOutDialog } from './components/SignOutDialog';
export { default as TwoFactorInput } from './components/TwoFA';

// Services
export { PasswordResetService } from './services/PasswordResetService';
export { ApiKeyService, shouldTouchApiKeyLastUsed, API_KEY_LAST_USED_WRITE_INTERVAL_MS } from './services/apiKeyService';

// Rate limiting
export * from './lib/security/rateLimiting';

// Server actions (Next.js / server-side entrypoints)
export * from './actions';

// SSO/OAuth registration system (for EE to register implementations)
export * from './lib/sso';

// Email provider registration system (decouples auth from email package)
export { registerAuthEmailProvider, getAuthEmailRegistry, resetAuthEmailRegistry } from './lib/emailRegistry';
export type { AuthEmailProvider } from './lib/emailRegistry';
