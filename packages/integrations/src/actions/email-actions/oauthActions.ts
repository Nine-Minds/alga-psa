'use server'

import { withAuth } from '@alga-psa/auth';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { requireOutboundEmailAdmin } from '../../lib/mspOutboundEmailAccess';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { generateMicrosoftAuthUrl, generateGoogleAuthUrl, generateNonce, type OAuthState } from '../../utils/email/oauthHelpers';
import {
  resolveMicrosoftEmailIssuerChoice,
  type MicrosoftEmailIssuerChoice,
} from '../../lib/microsoftEmailIssuerSelection';
import {
  createMicrosoftEmailOAuthState,
  getMicrosoftEmailOAuthSigningSecret,
  type MicrosoftEmailOAuthPurpose,
} from '../../utils/email/microsoftEmailOAuthState';
import { MICROSOFT_MULTI_TENANT_AUTHORITY, resolveMicrosoftOAuthAuthority } from '@alga-psa/shared/services/email/microsoftAuthority';
import { issueGoogleEmailOAuthState } from '../../utils/email/googleEmailOAuthState';
import { resolveGoogleEmailRedirectUri } from '../../utils/email/googleEmailRedirectUri';
import { storeMicrosoftEmailOAuthNonce } from '../../utils/email/microsoftEmailOAuthStateStore';
import { getMicrosoftEmailSetupMetadataInternal } from '../integrations/microsoftActions';
import { resolveGoogleMailboxOAuthClient } from '@alga-psa/shared/services/email/providers/googleMailboxOAuthClient';

export const initiateEmailOAuth = withAuth(async (
  user,
  { tenant },
  params: {
    provider: 'microsoft' | 'google';
    providerId?: string;
    redirectUri?: string;
    /**
     * Explicit issuer choice for Microsoft mailbox authorization. Required for
     * Microsoft; the server resolves and validates it — it never infers the
     * app from the tenant Email binding.
     */
    issuer?: MicrosoftEmailIssuerChoice;
    /** create vs reconnect. Defaults to reconnect when a providerId is present. */
    purpose?: MicrosoftEmailOAuthPurpose;
  }
): Promise<{ success: true; authUrl: string; state: string } | { success: false; error: string; errorCode?: string }> => {

  try {
    // Same rule as the other mailbox mutations and both OAuth callbacks:
    // an internal user with ticket_settings:update.
    const { knex } = await createTenantKnex();
    if ((user as any).user_type !== 'internal' || !(await requireOutboundEmailAdmin(user as any, knex)).allowed) {
      return { success: false, error: 'Forbidden: insufficient permissions' };
    }

    if (params.provider === 'google' && !params.providerId) {
      return { success: false, error: 'providerId is required for Google' };
    }

    // If providerId is specified, ensure it belongs to the caller's tenant
    if (params.providerId) {
      const exists = await tenantDb(knex, tenant).table('email_providers')
        .where({ id: params.providerId })
        .first();
      if (!exists || (params.provider === 'google' && exists.provider_type !== 'google')) {
        return { success: false, error: 'Invalid providerId for tenant' };
      }
    }

    const { provider, providerId, redirectUri } = params;
    const secretProvider = await getSecretProviderInstance();

    let clientId: string | null = null;
    let effectiveRedirectUri = redirectUri || '';
    let microsoftCredentialSource: 'tenant' | 'platform' | undefined;
    let msTenantAuthority: string = MICROSOFT_MULTI_TENANT_AUTHORITY;

    if (provider === 'google') {
      const redirect = await resolveGoogleEmailRedirectUri(redirectUri);
      if (redirect.refusal) {
        return { success: false, error: redirect.refusal };
      }
      effectiveRedirectUri = redirect.redirectUri;

      // Google is always tenant-owned (CE and EE): do not fall back to app-level secrets.
      try {
        clientId = (await resolveGoogleMailboxOAuthClient({ tenant })).clientId;
      } catch {
        clientId = null;
      }
    } else {
      // Explicit issuer selection is mandatory for Microsoft. The server
      // resolves and validates ownership + Email capability + readiness and
      // returns the issuing app's credentials, never the tenant binding's.
      const resolution = await resolveMicrosoftEmailIssuerChoice(tenant, params.issuer);

      clientId = resolution.clientId;
      microsoftCredentialSource = resolution.issuerKind === 'managed' ? 'platform' : 'tenant';
      // Issuer kind decides the authority: managed -> common, tenant-owned ->
      // the profile's directory ID. The callback derives it from the same
      // revalidated resolution, so authorize and token exchange always agree.
      msTenantAuthority = resolveMicrosoftOAuthAuthority({
        issuerKind: resolution.issuerKind === 'managed' ? 'platform-managed' : 'tenant-owned',
        profileTenantId: resolution.microsoftTenantId,
      });
      effectiveRedirectUri = (await getMicrosoftEmailSetupMetadataInternal()).mailboxRedirectUri;
    }

    if (!effectiveRedirectUri) {
      const base =
        process.env.NEXT_PUBLIC_BASE_URL ||
        (await secretProvider.getAppSecret('NEXT_PUBLIC_BASE_URL')) ||
        process.env.NEXTAUTH_URL ||
        (await secretProvider.getAppSecret('NEXTAUTH_URL')) ||
        'http://localhost:3000';
      effectiveRedirectUri = `${base}/api/auth/${provider}/callback`;
    }

    if (!clientId) {
      return { success: false, error: `${provider} OAuth client ID not configured` };
    }

    const state: OAuthState = {
      tenant,
      userId: user.user_id,
      providerId,
      redirectUri: effectiveRedirectUri,
      timestamp: Date.now(),
      nonce: generateNonce(),
      hosted: microsoftCredentialSource === 'platform',
      microsoftCredentialSource,
    };

    let authUrl: string;
    let returnedState = Buffer.from(JSON.stringify(state)).toString('base64');

    if (provider === 'microsoft' && params.issuer) {
      // Signed state carries the complete non-secret selection context so the
      // callback can revalidate eligibility and detect tampering/replay.
      const signingSecret = await getMicrosoftEmailOAuthSigningSecret();
      if (!signingSecret) {
        return { success: false, error: 'OAuth state signing is not configured on this server.', errorCode: 'ms_email_invalid_state' };
      }
      const purpose: MicrosoftEmailOAuthPurpose =
        params.purpose ?? (providerId ? 'reconnect' : 'create');
      const signed = createMicrosoftEmailOAuthState({
        purpose,
        tenant,
        userId: user.user_id,
        providerId,
        issuer: params.issuer,
        clientId,
        redirectUri: effectiveRedirectUri,
        secret: signingSecret,
      });
      await storeMicrosoftEmailOAuthNonce(signed.payload.nonce);

      authUrl = generateMicrosoftAuthUrl(clientId, effectiveRedirectUri, state, undefined as any, msTenantAuthority, signed.token);
      returnedState = signed.token;
    } else if (provider === 'google') {
      // Signed, expiring, single-use state bound to tenant, initiating user,
      // provider record, OAuth client and redirect URI.
      const signedState = await issueGoogleEmailOAuthState({
        tenant,
        userId: user.user_id,
        providerId,
        clientId,
        redirectUri: effectiveRedirectUri,
      });
      authUrl = generateGoogleAuthUrl(clientId, state.redirectUri, state, undefined, signedState);
      returnedState = signedState;
    } else {
      authUrl = generateMicrosoftAuthUrl(clientId, state.redirectUri, state, undefined as any, msTenantAuthority);
    }

    return { success: true, authUrl, state: returnedState };
  } catch (err: any) {
    const errorCode =
      typeof err?.code === 'string' ? err.code : undefined;
    console.error('[EmailOAuthActions] Failed to initiate OAuth', {
      provider: params.provider,
      providerId: params.providerId,
      error: err,
    });
    return { success: false, error: err?.message || 'Failed to initiate OAuth', errorCode };
  }
});
