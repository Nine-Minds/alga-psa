import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers.js';
import { tenantDb } from '@alga-psa/db';
import { createTenantKnex, runWithTenant } from '../../../../../lib/db';
import { configureGmailProvider } from '@alga-psa/integrations/services/email/gmailProviderConfiguration';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import axios from 'axios';
import { renderOpenerCallbackPage, type OAuthOpenerStatusInput } from '@alga-psa/shared/lib/oauth/openerMessaging';
import {
  consumeGoogleEmailOAuthNonce,
  verifyGoogleEmailOAuthState,
  verifyGoogleEmailOAuthStateRelationships,
} from '@alga-psa/integrations/utils/email/googleEmailOAuthState';
import { getCanonicalGoogleEmailRedirectUri } from '@alga-psa/integrations/utils/email/googleEmailRedirectUri';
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

    // Post a status-only payload to this origin (never "*"). Tokens are stored
    // server-side and never reach the browser.
    const respondWithPostMessage = (message: OAuthOpenerStatusInput) =>
      new NextResponse(
        renderOpenerCallbackPage({ title: 'Google OAuth Callback', message }),
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      );
    const fail = (errorCode: string, description: string) =>
      respondWithPostMessage({
        provider: 'google',
        success: false,
        error: errorCode,
        errorDescription: description,
      });

    // Handle OAuth errors
    if (error) {
      console.error('Google OAuth error:', error, errorDescription);
      return fail(error, 'Google authorization failed. Please try again.');
    }

    // Validate required parameters
    if (!code || !state) {
      return fail('missing_parameters', 'Authorization code or state parameter is missing');
    }

    // The state must be a signed, unexpired Google-email state.
    const stateData = await verifyGoogleEmailOAuthState(state);
    if (!stateData) {
      return fail('invalid_state', 'Invalid or expired state parameter');
    }

    // Single use: atomically consume the nonce so a state cannot be replayed.
    if (!(await consumeGoogleEmailOAuthNonce(stateData.nonce))) {
      return fail('replayed_state', 'This authorization has already been used. Please retry.');
    }

    // The same user, in the same tenant, must complete the flow.
    const sessionUser = await getCurrentUser();
    if (!sessionUser?.tenant || sessionUser.tenant !== stateData.tenant) {
      console.error('[Google OAuth] Session tenant does not match state tenant');
      return fail('tenant_mismatch', 'Your session does not match the requested tenant. Please sign in and retry.');
    }
    if (!sessionUser.user_id || sessionUser.user_id !== stateData.userId) {
      return fail('user_mismatch', 'This authorization was started by a different user.');
    }

    // Signing in is not enough: finishing this flow replaces mailbox tokens and
    // provisions Gmail delivery, so require the same authority as saving a
    // provider. A permission lookup that fails refuses too.
    let guardKnex: Awaited<ReturnType<typeof createTenantKnex>>['knex'];
    try {
      ({ knex: guardKnex } = await createTenantKnex(stateData.tenant));
      await assertProviderMutationAuthority(sessionUser, guardKnex);
    } catch (authorityError: any) {
      console.error('[Google OAuth] Refusing callback: not authorized to manage email providers', {
        tenant: sessionUser.tenant,
        userId: sessionUser.user_id,
        error: authorityError?.message,
      });
      return fail('forbidden', 'You do not have permission to configure email providers.');
    }

    const providerId = stateData.recordId;
    if (!providerId) {
      return fail('provider_mismatch', 'The mailbox provider is no longer valid for this authorization.');
    }

    // Google is always tenant-owned (CE and EE): do not fall back to app-level secrets.
    let clientId: string | null = null;
    let clientSecret: string | null = null;
    try {
      const resolved = await resolveGoogleMailboxOAuthClient({ tenant: stateData.tenant });
      clientId = resolved.clientId;
      clientSecret = resolved.clientSecret;
    } catch {
      clientId = null;
      clientSecret = null;
    }
    if (!clientId || !clientSecret) {
      console.error('Google OAuth credentials not configured');
      return fail('configuration_error', 'OAuth credentials not configured');
    }

    // Provider ownership and type, client binding and redirect URI are verified
    // before any token exchange or write.
    const providerRow =
      (await tenantDb(guardKnex, stateData.tenant).table('email_providers').where({ id: providerId }).first()) ?? null;
    const guard = verifyGoogleEmailOAuthStateRelationships({
      payload: stateData,
      sessionUser,
      provider: providerRow,
      currentClientId: clientId,
      canonicalRedirectUri: await getCanonicalGoogleEmailRedirectUri(),
    });
    if (!guard.ok) {
      return fail(guard.code, guard.message);
    }
    const redirectUri = stateData.redirectUri as string;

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

      // Store the tokens before reporting anything. Without a new refresh token,
      // the stored one survives only if the current OAuth client issued it.
      try {
        console.log(`💾 Saving OAuth tokens to database for provider: ${providerId}`);
        const { knex } = await createTenantKnex();
        const db = tenantDb(knex, stateData.tenant);

        const tokenUpdate = db.table('google_email_provider_config')
          .where('email_provider_id', providerId);
        if (!refresh_token) {
          tokenUpdate
            .where('client_id', clientId)
            .whereNotNull('refresh_token')
            .whereNot('refresh_token', '');
        }
        const updatedRows = await tokenUpdate.update({
          access_token: access_token,
          ...(refresh_token ? { refresh_token } : {}),
          // Record which OAuth client issued this refresh token so refresh
          // can detect a later tenant client change. The secret stays in
          // tenant secrets.
          client_id: clientId,
          token_expires_at: expiresAt.toISOString(),
          updated_at: new Date().toISOString()
        });

        if (!updatedRows) {
          if (!refresh_token) {
            return fail(
              'reconnect_required',
              "Google did not return a refresh token. Remove this application's access in your Google account, then reconnect the mailbox."
            );
          }
          console.error('❌ Gmail OAuth token update matched no provider configuration', { providerId });
          return fail('persistence_failed', 'The authorization could not be saved. Please try again.');
        }

        console.log(`✅ OAuth tokens saved successfully for provider: ${providerId}`);

        // Mark provider connection as connected and clear any previous error
        try {
          await db.table('email_providers')
            .where('id', providerId)
            .update({
              status: 'connected',
              updated_at: knex.fn.now(),
            });
          console.log(`🔗 Provider ${providerId} marked as connected`);
        } catch (statusErr: any) {
          console.warn(`⚠️ Failed to update provider connection status for ${providerId}: ${statusErr.message}`);
        }
      } catch (dbError: any) {
        // Never log the error or its message: Knex puts bound values, here the
        // live tokens, into both.
        console.error('❌ Failed to save OAuth tokens to database', { providerId, code: dbError?.code });
        return fail('persistence_failed', 'The authorization could not be saved. Please try again.');
      }

      // After saving tokens, try to finalize Gmail setup (Pub/Sub + Watch) for this provider
      // Run with the tenant from state to avoid cookie/header mismatch
      try {
        await runWithTenant(stateData.tenant, async () => {
          const { knex } = await createTenantKnex();
          const db = tenantDb(knex, stateData.tenant);
          const googleConfig = await db.table('google_email_provider_config')
            .select('project_id')
            .where('email_provider_id', providerId)
            .first();

          if (googleConfig?.project_id) {
            console.log(`🔁 Finalizing Gmail provider after OAuth for provider ${providerId}`);
            const gmailResult = await configureGmailProvider({
              tenant: stateData.tenant,
              providerId,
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

      // Status only: the tokens were stored above.
      return respondWithPostMessage({ provider: 'google', success: true, providerId });
    } catch (tokenError: any) {
      console.error('Failed to exchange authorization code:', tokenError.response?.data || tokenError.message);
      
      return fail('token_exchange_failed', 'Google authorization failed. Please try again.');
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
