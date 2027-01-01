/**
 * Signed, single-use OAuth state for the Google (Gmail) mailbox flow.
 * Built on the shared mechanism in shared/lib/oauth/signedOAuthState.ts.
 */
import {
  createSignedOAuthState,
  validateSignedOAuthState,
  type SignedOAuthStatePayload,
} from '@alga-psa/shared/lib/oauth/signedOAuthState';
import { getOAuthStateSigningSecret, storeOAuthNonce, consumeOAuthNonce } from '../oauth/oauthNonceStore';

export const GOOGLE_EMAIL_OAUTH_PURPOSE = 'google_email';
const NONCE_NAMESPACE = 'google:email_oauth';

export async function issueGoogleEmailOAuthState(input: {
  tenant: string;
  userId: string;
  providerId?: string;
  clientId: string;
  redirectUri: string;
}): Promise<string> {
  const secret = await getOAuthStateSigningSecret();
  if (!secret) throw new Error('OAuth state signing is not configured on this server.');
  const { token, payload } = createSignedOAuthState({
    purpose: GOOGLE_EMAIL_OAUTH_PURPOSE,
    tenant: input.tenant,
    userId: input.userId,
    recordId: input.providerId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    secret,
  });
  await storeOAuthNonce(NONCE_NAMESPACE, payload.nonce);
  return token;
}

/** Verify signature/expiry/purpose only; does not consume the nonce. */
export async function verifyGoogleEmailOAuthState(
  token: string | null | undefined
): Promise<SignedOAuthStatePayload | null> {
  const secret = await getOAuthStateSigningSecret();
  return validateSignedOAuthState({ token, secret, expectedPurpose: GOOGLE_EMAIL_OAUTH_PURPOSE });
}

export function consumeGoogleEmailOAuthNonce(nonce: string): Promise<boolean> {
  return consumeOAuthNonce(NONCE_NAMESPACE, nonce);
}

export type GoogleEmailStateGuardResult = { ok: true } | { ok: false; code: string; message: string };

/**
 * Relationships the callback must enforce before persisting tokens: session
 * tenant+user equal the initiator, the provider exists in the tenant and is a
 * Google email provider, the OAuth client matches the one the state was issued
 * for, and the redirect URI is the canonical one.
 */
export function verifyGoogleEmailOAuthStateRelationships(input: {
  payload: SignedOAuthStatePayload;
  sessionUser?: { user_id?: string | null; tenant?: string | null } | null;
  provider?: { id?: string | null; tenant?: string | null; provider_type?: string | null } | null;
  currentClientId: string | null;
  canonicalRedirectUri?: string | null;
}): GoogleEmailStateGuardResult {
  const { payload, sessionUser, provider } = input;
  const reject = (code: string, message: string): GoogleEmailStateGuardResult => ({ ok: false, code, message });

  if (!sessionUser?.tenant || sessionUser.tenant !== payload.tenant) {
    return reject('tenant_mismatch', 'Your session does not match the requested tenant. Please sign in and retry.');
  }
  if (!sessionUser.user_id || sessionUser.user_id !== payload.userId) {
    return reject('user_mismatch', 'This authorization was started by a different user.');
  }
  if (!payload.clientId || !input.currentClientId || payload.clientId !== input.currentClientId) {
    return reject('client_mismatch', 'The Google OAuth client changed since authorization started. Please retry.');
  }
  if (input.canonicalRedirectUri && payload.redirectUri !== new URL(input.canonicalRedirectUri).toString()) {
    return reject('redirect_mismatch', 'The OAuth redirect URI does not match this deployment.');
  }
  if (payload.recordId) {
    if (!provider || provider.id !== payload.recordId || provider.tenant !== payload.tenant || provider.provider_type !== 'google') {
      return reject('provider_mismatch', 'The mailbox provider is no longer valid for this authorization.');
    }
  }
  return { ok: true };
}
