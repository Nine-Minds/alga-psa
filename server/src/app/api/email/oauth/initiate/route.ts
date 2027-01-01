import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import {
  generateGoogleAuthUrl,
  generateNonce,
  OAuthState
} from '@/utils/email/oauthHelpers';
import { issueGoogleEmailOAuthState } from '@alga-psa/integrations/utils/email/googleEmailOAuthState';
import { assertTenantProductAccess, isProductAccessError, toProductAccessDeniedResponse } from '@/lib/productAccess';
import { createTenantKnex } from '@/lib/db';
import { assertProviderMutationAuthority, ProviderMutationForbiddenError } from '@/lib/email/providerMutationAuthority';
import { resolveGoogleMailboxOAuthClient } from '@alga-psa/shared/services/email/providers/googleMailboxOAuthClient';

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    await assertTenantProductAccess({
      tenantId: user.tenant,
      userId: user.user_id,
      capability: 'email_to_ticket',
      allowedProducts: ['psa', 'algadesk'],
    });

    const { knex, tenant } = await createTenantKnex(user.tenant);
    if (!tenant || tenant !== user.tenant) {
      return NextResponse.json({ error: 'Tenant mismatch' }, { status: 403 });
    }
    await assertProviderMutationAuthority(user, knex);

    const body = await request.json();
    const { provider, redirectUri } = body;

    if (!provider || !['microsoft', 'google'].includes(provider)) {
      return NextResponse.json({ error: 'Invalid provider' }, { status: 400 });
    }

    // Microsoft mailbox OAuth must go through the signed explicit-selection
    // flow (initiateEmailOAuth server action), which issues a
    // base64url(JSON).HMAC state token that the callback verifies. This
    // unsigned HTTP initiate must never mint Microsoft state: the callback
    // rejects unsigned state, so a Microsoft flow started here could never
    // complete and would only teach callers the wrong path.
    if (provider === 'microsoft') {
      return NextResponse.json({
        error: 'Microsoft mailbox OAuth must be initiated from the mailbox form with an explicit application selection.',
      }, { status: 400 });
    }

    // Get OAuth credentials - use hosted credentials for EE or tenant-specific secrets for CE
    const secretProvider = await getSecretProviderInstance();
    let clientId: string | null = null;
    let effectiveRedirectUri = redirectUri;

    // Microsoft was rejected above: only Google flows through this unsigned
    // HTTP initiate, and Google is always tenant-owned (CE and EE) — no
    // fallback to app-level secrets.
    try {
      clientId = (await resolveGoogleMailboxOAuthClient({ tenant: user.tenant })).clientId;
    } catch {
      clientId = null;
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
      return NextResponse.json({ 
        error: `${provider} OAuth client ID not configured` 
      }, { status: 409 });
    }

    // Generate OAuth state
    const state: OAuthState = {
      tenant: user.tenant,
      userId: user.user_id,
      providerId: body.providerId,
      redirectUri: effectiveRedirectUri || `${await secretProvider.getAppSecret('NEXT_PUBLIC_BASE_URL')}/api/auth/${provider}/callback`,
      timestamp: Date.now(),
      nonce: generateNonce(),
      hosted: false
    };

    // Signed, expiring, single-use state bound to the initiating user, provider
    // record, OAuth client and redirect URI (verified by the Google callback).
    const signedState = await issueGoogleEmailOAuthState({
      tenant: user.tenant,
      userId: user.user_id,
      providerId: body.providerId,
      clientId,
      redirectUri: state.redirectUri,
    });
    const authUrl = generateGoogleAuthUrl(clientId, state.redirectUri, state, undefined, signedState);

    return NextResponse.json({
      success: true,
      authUrl,
      provider,
      state: signedState
    });

  } catch (error: any) {
    if (error instanceof ProviderMutationForbiddenError) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    if (isProductAccessError(error)) {
      return toProductAccessDeniedResponse(error);
    }
    console.error('Error initiating OAuth:', error);
    return NextResponse.json(
      { error: 'Failed to initiate OAuth. Please try again.' },
      { status: 500 }
    );
  }
}
