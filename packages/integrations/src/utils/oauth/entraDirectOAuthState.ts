/**
 * Signed, single-use OAuth state for the Entra Direct connect flow.
 * Built on the shared mechanism in shared/lib/oauth/signedOAuthState.ts.
 */
import {
  createSignedOAuthState,
  validateSignedOAuthState,
  type SignedOAuthStatePayload,
} from '@alga-psa/shared/lib/oauth/signedOAuthState';
import { getOAuthStateSigningSecret, storeOAuthNonce, consumeOAuthNonce } from './oauthNonceStore';

export const ENTRA_DIRECT_OAUTH_PURPOSE = 'entra_direct';
const NONCE_NAMESPACE = 'entra:direct_oauth';

export async function issueEntraDirectOAuthState(input: {
  tenant: string;
  userId: string;
  clientId: string;
  redirectUri: string;
}): Promise<string> {
  const secret = await getOAuthStateSigningSecret();
  if (!secret) throw new Error('OAuth state signing is not configured on this server.');
  const { token, payload } = createSignedOAuthState({
    purpose: ENTRA_DIRECT_OAUTH_PURPOSE,
    tenant: input.tenant,
    userId: input.userId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    secret,
  });
  await storeOAuthNonce(NONCE_NAMESPACE, payload.nonce);
  return token;
}

export async function verifyEntraDirectOAuthState(
  token: string | null | undefined
): Promise<SignedOAuthStatePayload | null> {
  const secret = await getOAuthStateSigningSecret();
  return validateSignedOAuthState({ token, secret, expectedPurpose: ENTRA_DIRECT_OAUTH_PURPOSE });
}

export function consumeEntraDirectOAuthNonce(nonce: string): Promise<boolean> {
  return consumeOAuthNonce(NONCE_NAMESPACE, nonce);
}
