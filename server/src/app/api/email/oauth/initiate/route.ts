import { NextRequest, NextResponse } from 'next/server';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import {
  generateGoogleAuthUrl,
  generateNonce,
  OAuthState
} from '@/utils/email/oauthHelpers';
import { issueGoogleEmailOAuthState } from '@alga-psa/integrations/utils/email/googleEmailOAuthState';
import { resolveGoogleEmailRedirectUri } from '@alga-psa/integrations/utils/email/googleEmailRedirectUri';
import { tenantDb } from '@alga-psa/db';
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

    // Only Google flows from here. The provider record must exist first so the
    // callback has somewhere to store the tokens.
    const providerId = typeof body.providerId === 'string' ? body.providerId : '';
    if (!providerId) {
      return NextResponse.json({ error: 'providerId is required for Google' }, { status: 400 });
    }
    const providerRow = await tenantDb(knex, tenant).table('email_providers').where({ id: providerId }).first();
    if (!providerRow || providerRow.provider_type !== 'google') {
      return NextResponse.json({ error: 'Invalid providerId for tenant' }, { status: 400 });
    }

    const redirect = await resolveGoogleEmailRedirectUri(redirectUri);
    if (redirect.refusal) {
      return NextResponse.json({ error: redirect.refusal }, { status: 400 });
    }

    // Google is always tenant-owned (CE and EE): no fallback to app-level secrets.
    let clientId: string | null = null;
    try {
      clientId = (await resolveGoogleMailboxOAuthClient({ tenant: user.tenant })).clientId;
    } catch {
      clientId = null;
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
      providerId,
      redirectUri: redirect.redirectUri,
      timestamp: Date.now(),
      nonce: generateNonce(),
      hosted: false
    };

    // Signed, expiring, single-use state bound to the initiating user, provider
    // record, OAuth client and redirect URI (verified by the Google callback).
    const signedState = await issueGoogleEmailOAuthState({
      tenant: user.tenant,
      userId: user.user_id,
      providerId,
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
