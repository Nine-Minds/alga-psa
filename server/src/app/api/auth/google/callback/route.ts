import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers.js';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import { createTenantKnex, runWithTenant } from '../../../../../lib/db';
import { configureGmailProvider } from '@alga-psa/integrations/services/email/gmailProviderConfiguration';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import axios from 'axios';
import { hasPermission } from '@alga-psa/auth/rbac';
import { renderOpenerCallbackPage, type OAuthOpenerStatusInput } from '@alga-psa/shared/lib/oauth/openerMessaging';
import {
  consumeGoogleEmailOAuthNonce,
  verifyGoogleEmailOAuthState,
  verifyGoogleEmailOAuthStateRelationships,
} from '@alga-psa/integrations/utils/email/googleEmailOAuthState';
import { assertProviderMutationAuthority } from '@/lib/email/providerMutationAuthority';
import { resolveGoogleMailboxOAuthClient } from '@alga-psa/shared/services/email/providers/googleMailboxOAuthClient';

// make this dynamic
export const dynamic = 'force-dynamic';

/**
 * Google OAuth callback endpoint
 * Handles the authorization code exchange for access and refresh tokens
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');
    const errorDescription = searchParams.get('error_description');

    // Respond with a status-only payload posted to the exact application origin
    // (never "*"). Tokens are persisted server-side and never sent to the opener.
    const respondWithPostMessage = (payload: Record<string, any>) =>
      new NextResponse(
        renderOpenerCallbackPage({ title: 'Google OAuth Callback', message: payload as OAuthOpenerStatusInput }),
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      );

    // Handle OAuth errors
    if (error) {
      console.error('Google OAuth error:', error, errorDescription);
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        success: false,
        error,
        errorDescription: 'Google authorization failed. Please try again.'
      });
    }

    // Validate required parameters
    if (!code || !state) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        success: false,
        error: 'missing_parameters',
        errorDescription: 'Authorization code or state parameter is missing'
      });
    }

    const fail = (errorCode: string, description: string) =>
      respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        success: false,
        error: errorCode,
        errorDescription: description,
      });

    // The state must be a signed, unexpired Google-email state; a plain
    // base64 JSON blob (forgeable) is rejected.
    const stateData = await verifyGoogleEmailOAuthState(state);
    if (!stateData) {
      return fail('invalid_state', 'Invalid or expired state parameter');
    }

    // Single use: atomically consume the nonce so a state cannot be replayed.
    if (!(await consumeGoogleEmailOAuthNonce(stateData.nonce))) {
      return fail('replayed_state', 'This authorization has already been used. Please retry.');
    }

    // The callback must be completed by the same authenticated user (and tenant)
    // that initiated the flow.
    const sessionUser = await getCurrentUser();
    if (!sessionUser?.tenant || sessionUser.tenant !== stateData.tenant) {
      console.error('[Google OAuth] Session tenant does not match state tenant');
      return fail('tenant_mismatch', 'Your session does not match the requested tenant. Please sign in and retry.');
    }
    if (!sessionUser.user_id || sessionUser.user_id !== stateData.userId) {
      return fail('user_mismatch', 'This authorization was started by a different user.');
    }

    // Re-check authorization at persistence time.
    const canWrite = await hasPermission(sessionUser as any, 'system_settings', stateData.recordId ? 'update' : 'create');
    if (!canWrite) {
      return fail('forbidden', 'You do not have permission to configure email providers.');
    }

    // Signing in is not enough: finishing this flow replaces mailbox tokens and
    // provisions Gmail delivery, so require the same authority as saving a
    // provider. A permission lookup that fails refuses too.
    try {
      const { knex } = await createTenantKnex(sessionUser.tenant);
      await assertProviderMutationAuthority(sessionUser, knex);
    } catch (authorityError: any) {
      console.error('[Google OAuth] Refusing callback: not authorized to manage email providers', {
        tenant: sessionUser.tenant,
        userId: sessionUser.user_id,
        error: authorityError?.message,
      });
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        success: false,
        error: 'forbidden',
        errorDescription: 'You do not have permission to manage email providers.'
      });
    }

    // Get OAuth client credentials - check if this is a hosted EE flow
    const secretProvider = await getSecretProviderInstance();
    let clientId: string | null = null;
    let clientSecret: string | null = null;

    // Google is always tenant-owned (CE and EE): do not fall back to app-level secrets.
    try {
      const resolved = await resolveGoogleMailboxOAuthClient({ tenant: stateData.tenant });
      clientId = resolved.clientId;
      clientSecret = resolved.clientSecret;
    } catch {
      clientId = null;
      clientSecret = null;
    }

    // The redirect URI is the canonical value bound into the signed state.
    const redirectUri = stateData.redirectUri as string;

    // Provider ownership/type and client binding are verified before any token
    // exchange or write.
    let providerRow: { id?: string; tenant?: string; provider_type?: string } | null = null;
    if (stateData.recordId) {
      const { knex: guardKnex } = await createTenantKnex();
      providerRow =
        (await tenantDb(guardKnex, stateData.tenant).table('email_providers').where({ id: stateData.recordId }).first()) ?? null;
    }
    const guard = verifyGoogleEmailOAuthStateRelationships({
      payload: stateData,
      sessionUser,
      provider: providerRow,
      currentClientId: clientId,
    });
    if (!guard.ok) {
      return fail(guard.code, guard.message);
    }
    const providerIdFromState = stateData.recordId;

    if (!clientId || !clientSecret) {
      console.error('Google OAuth credentials not configured');
      return fail('configuration_error', 'OAuth credentials not configured');
    }

    // Exchange authorization code for tokens
    try {
      const tokenUrl = 'https://oauth2.googleapis.com/token';
      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri
      });

      const response = await axios.post(tokenUrl, params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      const { access_token, refresh_token, expires_in } = response.data;

      // Calculate expiration time
      const expiresAt = new Date(Date.now() + expires_in * 1000);

      // Save tokens to database if provider ID is available
      if (providerIdFromState) {
        try {
          console.log(`💾 Saving OAuth tokens to database for provider: ${providerIdFromState}`);
          const { knex } = await createTenantKnex();
          const db = tenantDb(knex, stateData.tenant);
          
          await db.table('google_email_provider_config')
            .where('email_provider_id', providerIdFromState)
            .update({
              access_token: access_token,
              refresh_token: refresh_token || null,
              // Record which OAuth client issued this refresh token so refresh
              // can detect a later tenant client change. The secret stays in
              // tenant secrets.
              client_id: clientId,
              token_expires_at: expiresAt.toISOString(),
              updated_at: new Date().toISOString()
            });
            
          console.log(`✅ OAuth tokens saved successfully for provider: ${providerIdFromState}`);

          // Mark provider connection as connected and clear any previous error
          try {
            await db.table('email_providers')
              .where('id', providerIdFromState)
              .update({
                status: 'connected',
                updated_at: knex.fn.now(),
              });
            console.log(`🔗 Provider ${providerIdFromState} marked as connected`);
          } catch (statusErr: any) {
            console.warn(`⚠️ Failed to update provider connection status for ${providerIdFromState}: ${statusErr.message}`);
          }
        } catch (dbError: any) {
          console.error(`❌ Failed to save OAuth tokens to database: ${dbError.message}`, dbError);
          // Don't fail the OAuth flow - tokens will still be returned to frontend
        }
      } else {
        console.log('⚠️  No provider ID in state, skipping database token save');
      }

      // After saving tokens, try to finalize Gmail setup (Pub/Sub + Watch) for this provider
      // Run with the tenant from state to avoid cookie/header mismatch
      if (providerIdFromState && stateData.tenant) {
        try {
          await runWithTenant(stateData.tenant, async () => {
            const { knex } = await createTenantKnex();
            const db = tenantDb(knex, stateData.tenant);
            const googleConfig = await db.table('google_email_provider_config')
              .select('project_id')
              .where('email_provider_id', providerIdFromState)
              .first();

            if (googleConfig?.project_id) {
              console.log(`🔁 Finalizing Gmail provider after OAuth for provider ${providerIdFromState}`);
              const gmailResult = await configureGmailProvider({
                tenant: stateData.tenant,
                providerId: providerIdFromState,
                projectId: googleConfig.project_id,
                force: true
              });
              if (gmailResult.authFailureRecovery === 'failed') {
                // The OAuth exchange succeeded but the auth-failure recovery
                // could not reconcile/clear the pause; the durable settings
                // banner keeps prompting until a retry completes recovery.
                console.warn('⚠️ Gmail auth-failure recovery after OAuth reconnect failed (provider stays paused)');
              }
            } else {
              console.warn('⚠️ Skipping Gmail finalize: project_id missing');
            }
          });
        } catch (finalizeError: any) {
          console.error('⚠️ Failed to finalize Gmail provider after OAuth:', finalizeError?.message || finalizeError);
        }
      }

      // Return success status only; tokens were persisted server-side above
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        success: true,
        providerId: providerIdFromState,
      });
    } catch (tokenError: any) {
      console.error('Failed to exchange authorization code:', tokenError.response?.data || tokenError.message);
      
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        success: false,
        error: 'token_exchange_failed',
        errorDescription: 'Google authorization failed. Please try again.'
      });
    }
  } catch (error: any) {
    console.error('Unexpected error in Google OAuth callback:', error);
    
    return new NextResponse(
      renderOpenerCallbackPage({
        title: 'Google OAuth Callback',
        message: {
          provider: 'google',
          success: false,
          error: 'unexpected_error',
          errorDescription: 'Google authorization failed. Please try again.',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/html' } }
    );
  }
}
