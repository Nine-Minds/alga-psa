import { assertImapOauthCredentialIssuerBound, isImapOauthCredentialIssuerBound, getImapOauthSecretNames } from './imapOutboundTarget';
/**
 * IMAP OAuth token refresh, shared by the inbound queue processor and the
 * provider lifecycle recovery path. Extracted so both callers use the same
 * secret resolution and persistence behavior without import cycles.
 */

import { tenantDb } from '@alga-psa/db';
import type { getAdminConnection } from '@alga-psa/db/admin';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { assertSafeOutboundUrl, postValidatedOutboundForm } from '../net/outboundAddressPolicy';
import { getImapCredentialSecret } from './imapCredentialSecrets';

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Send credential-bearing IMAP OAuth form data only to the validated endpoint.
 * Token services must not redirect these requests to another recipient.
 */
export async function postImapOAuthToken(url: string, body: URLSearchParams) {
  return postValidatedOutboundForm(url, body);
}

type ImapOauthCredentialConfig = {
  id: string;
  tenant: string;
  credential_generation?: string | null;
  oauth_token_url?: string | null;
  oauth_credentials_token_url?: string | null;
  oauth_credentials_secret_version?: number | null;
  oauth_client_secret?: string | null;
  refresh_token?: string | null;
};

export async function getImapOauthAuthorizationCredentials(provider: ImapOauthCredentialConfig) {
  if (!isImapOauthCredentialIssuerBound(provider)) {
    return { clientSecret: provider.oauth_credentials_token_url == null ? provider.oauth_client_secret || null : null, refreshToken: null };
  }
  const secretProvider = await getSecretProviderInstance();
  const names = getImapOauthSecretNames(provider);
  const clientSecret = provider.credential_generation
    ? await getImapCredentialSecret(secretProvider, provider.tenant, provider.id, 'oauth_client_secret', provider.credential_generation)
    : await secretProvider.getTenantSecret(provider.tenant, names.clientSecret);
  const refreshToken = provider.credential_generation
    ? await getImapCredentialSecret(secretProvider, provider.tenant, provider.id, 'refresh_token', provider.credential_generation)
    : await secretProvider.getTenantSecret(provider.tenant, names.refreshToken);
  return { clientSecret: clientSecret || provider.oauth_client_secret || null, refreshToken: refreshToken || provider.refresh_token || null };
}

export async function getImapOauthSecrets(provider: ImapOauthCredentialConfig) {
  assertImapOauthCredentialIssuerBound(provider);
  return getImapOauthAuthorizationCredentials(provider);
}

export async function refreshImapAccessToken(params: {
  provider: {
    id: string;
    tenant: string;
    oauth_token_url?: string | null;
    oauth_credentials_token_url?: string | null;
    oauth_credentials_secret_version?: number | null;
    oauth_client_id?: string | null;
    oauth_client_secret?: string | null;
    refresh_token?: string | null;
    access_token?: string | null;
    token_expires_at?: string | null;
    credential_generation?: string | null;
  };
  db: Awaited<ReturnType<typeof getAdminConnection>>;
}): Promise<string> {
  const { provider, db } = params;
  if (!provider.oauth_token_url || !provider.oauth_client_id) {
    throw new Error('IMAP OAuth token URL or client ID missing');
  }

  assertImapOauthCredentialIssuerBound(provider);
  await assertSafeOutboundUrl(provider.oauth_token_url);
  const { clientSecret, refreshToken } = await getImapOauthSecrets(provider);
  if (!refreshToken) {
    throw new Error('IMAP OAuth refresh token missing');
  }

  const paramsBody = new URLSearchParams();
  paramsBody.append('grant_type', 'refresh_token');
  paramsBody.append('refresh_token', refreshToken);
  paramsBody.append('client_id', provider.oauth_client_id);
  if (clientSecret) {
    paramsBody.append('client_secret', clientSecret);
  }

  let response;
  try { response = await postImapOAuthToken(provider.oauth_token_url, paramsBody); }
  catch { throw new Error('IMAP OAuth token refresh failed'); }
  const accessToken = asNonEmptyString(response?.data?.access_token);
  if (!accessToken) {
    throw new Error('IMAP OAuth refresh returned no access token');
  }

  const expiresInSeconds = Number(response?.data?.expires_in || 3600);
  const expiresAt = new Date(
    Date.now() + (Number.isFinite(expiresInSeconds) ? expiresInSeconds : 3600) * 1000
  ).toISOString();

  const updatedCount = await tenantDb(db, provider.tenant).table('imap_email_provider_config')
    .where({ email_provider_id: provider.id })
    .andWhere('credential_generation', provider.credential_generation ?? null)
    .update({
      access_token: accessToken,
      token_expires_at: expiresAt,
      updated_at: db.fn.now(),
    });

  if (updatedCount === 0) throw new Error('IMAP OAuth refresh became stale because the credential scope changed');

  provider.access_token = accessToken;
  provider.token_expires_at = expiresAt;
  console.info('[ImapOauthToken] refreshed IMAP OAuth access token', {
    event: 'imap_oauth_refresh',
    tenantId: provider.tenant,
    providerId: provider.id,
    expiresAt,
  });

  return accessToken;
}
