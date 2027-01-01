/**
 * The one Gmail OAuth redirect URI this deployment accepts, shared by both
 * initiate paths and the callback.
 */
import { getSecretProviderInstance } from '@alga-psa/core/secrets';

export async function getCanonicalGoogleEmailRedirectUri(): Promise<string> {
  const secretProvider = await getSecretProviderInstance();
  const base =
    process.env.NEXT_PUBLIC_BASE_URL ||
    (await secretProvider.getAppSecret('NEXT_PUBLIC_BASE_URL')) ||
    process.env.NEXTAUTH_URL ||
    (await secretProvider.getAppSecret('NEXTAUTH_URL')) ||
    'http://localhost:3000';
  return new URL(`${base.replace(/\/+$/, '')}/api/auth/google/callback`).toString();
}

/**
 * Check a caller-supplied redirect URI. A different one is refused rather than
 * replaced: the popup would otherwise land on another origin than its opener.
 * `refusal` carries the message for the user, and is null when accepted.
 */
export async function resolveGoogleEmailRedirectUri(
  requested?: string | null
): Promise<{ redirectUri: string; refusal: string | null }> {
  const canonical = await getCanonicalGoogleEmailRedirectUri();
  let refusal: string | null = null;
  if (requested) {
    let normalized: string | null = null;
    try {
      normalized = new URL(requested).toString();
    } catch {
      normalized = null;
    }
    if (normalized !== canonical) {
      refusal = `Gmail can only be connected from ${new URL(canonical).origin}. Open the application at that address and try again.`;
    }
  }
  return { redirectUri: canonical, refusal };
}
