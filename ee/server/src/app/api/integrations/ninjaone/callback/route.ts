export const dynamic = 'force-dynamic';

/**
 * NinjaOne OAuth Callback Endpoint
 *
 * Handles the OAuth callback from NinjaOne, exchanges the authorization code
 * for access tokens, and stores the credentials securely.
 */

import { NextResponse, NextRequest } from 'next/server';
import axios from 'axios';
import fs from 'fs';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { tenantDb } from '@alga-psa/db';
import { TIER_FEATURES } from '@alga-psa/types';
import { createTenantKnex, runWithTenant } from '../../../../../lib/db';
import {
  NINJAONE_REGIONS,
  NinjaOneRegion,
  NinjaOneOAuthTokenResponse,
  NinjaOneOAuthCredentials,
  NinjaOneWebhookFailureReason,
  NINJAONE_WEBHOOK_ERROR_PARAM,
} from '../../../../../interfaces/ninjaone.interfaces';
import { NinjaOneClient } from '../../../../../lib/integrations/ninjaone/ninjaOneClient';
import {
  registerNinjaOneWebhook,
  generateWebhookSecret,
} from '../../../../../lib/integrations/ninjaone/webhooks/webhookRegistration';
import {
  clearNinjaOneReconnectRequiredState,
  scheduleNinjaOneProactiveRefresh,
} from '../../../../../lib/integrations/ninjaone/proactiveRefresh';
import { publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import { assertTenantTierAccess } from 'server/src/lib/tier-gating/assertTierAccess';
import { buildIntegrationConnectedPayload } from '@alga-psa/workflow-streams';

// Secret names
const NINJAONE_CLIENT_ID_SECRET = 'ninjaone_client_id';
const NINJAONE_CLIENT_SECRET_SECRET = 'ninjaone_client_secret';
const NINJAONE_CREDENTIALS_SECRET = 'ninjaone_credentials';

// Path to ngrok URL file (written by ngrok-sync container)
const NGROK_URL_FILE = '/app/ngrok/url';

const readNgrokUrl = () => {
  try {
    if (fs.existsSync(NGROK_URL_FILE)) {
      const ngrokUrl = fs.readFileSync(NGROK_URL_FILE, 'utf-8').trim();
      if (ngrokUrl) {
        return ngrokUrl;
      }
    }
  } catch (error) {
    // Ignore file read errors, fall back to env vars
  }
  return null;
};

// App base URL for redirects - priority: NINJAONE_REDIRECT_URI, ngrok file, NEXTAUTH_URL
const getAppBaseUrl = () => {
  if (process.env.NINJAONE_REDIRECT_URI) {
    try {
      return new URL(process.env.NINJAONE_REDIRECT_URI).origin;
    } catch (error) {
      // Ignore invalid URL and continue to fallbacks
    }
  }

  const ngrokUrl = readNgrokUrl();
  if (ngrokUrl) {
    return ngrokUrl;
  }

  // Fall back to environment variables
  return process.env.NEXTAUTH_URL || process.env.APP_BASE_URL || 'http://localhost:3000';
};

const APP_BASE_URL = getAppBaseUrl();

// Redirect URI - should match the connect endpoint
const getRedirectUri = () => {
  if (process.env.NINJAONE_REDIRECT_URI) {
    return process.env.NINJAONE_REDIRECT_URI;
  }
  const ngrokUrl = readNgrokUrl();
  if (ngrokUrl) {
    return `${ngrokUrl}/api/integrations/ninjaone/callback`;
  }
  return `${APP_BASE_URL}/api/integrations/ninjaone/callback`;
};

// UI redirect URLs - category=rmm keeps the user on the RMM tab, rmmProvider opens
// the NinjaOne card, which is what reads the status
const NINJAONE_SETTINGS_URL = '/msp/settings/integrations?category=rmm&rmmProvider=ninjaone';
const SUCCESS_REDIRECT_URL = `${NINJAONE_SETTINGS_URL}&ninjaone_status=success`;
const FAILURE_REDIRECT_URL = `${NINJAONE_SETTINGS_URL}&ninjaone_status=failure&error=`;

// State timeout (10 minutes)
const STATE_TIMEOUT_MS = 10 * 60 * 1000;

interface StatePayload {
  tenantId: string;
  region: NinjaOneRegion;
  csrf: string;
  timestamp: number;
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get('code');
  const state = searchParams.get('state');
  const ninjaError = searchParams.get('error');
  const ninjaErrorDescription = searchParams.get('error_description');

  // Log all incoming parameters for debugging
  console.log('[NinjaOne Callback] Received callback with params:', {
    hasCode: !!code,
    hasState: !!state,
    error: ninjaError,
    errorDescription: ninjaErrorDescription,
    allParams: Object.fromEntries(searchParams.entries()),
    url: request.url,
  });

  // Helper function to create failure redirect
  const failureRedirect = (errorCode: string, message?: string) => {
    const url = new URL(FAILURE_REDIRECT_URL + encodeURIComponent(errorCode), APP_BASE_URL);
    if (message) {
      url.searchParams.append('message', message);
    }
    console.log(`[NinjaOne Callback] Redirecting to failure URL: ${url.toString()}`);
    return NextResponse.redirect(url);
  };

  // Helper function to create success redirect
  const successRedirect = (webhookFailure: NinjaOneWebhookFailureReason | null) => {
    const url = new URL(SUCCESS_REDIRECT_URL, APP_BASE_URL);
    if (webhookFailure) {
      // A code only: NinjaOne's own error text never goes into the URL.
      url.searchParams.set(NINJAONE_WEBHOOK_ERROR_PARAM, webhookFailure);
    }
    console.log(`[NinjaOne Callback] Redirecting to success URL: ${url.toString()}`);
    return NextResponse.redirect(url);
  };

  // Check for error response from NinjaOne
  if (ninjaError) {
    const errorMsg = ninjaErrorDescription || ninjaError;
    console.error('[NinjaOne Callback] NinjaOne returned an error:', {
      error: ninjaError,
      errorDescription: ninjaErrorDescription,
      fullUrl: request.url,
    });
    
    // Provide helpful error message for common errors
    let userFriendlyMessage = errorMsg;
    if (ninjaError === 'unauthorized_client' && errorMsg?.includes('redirect_uri')) {
      userFriendlyMessage = `Invalid redirect URI. Please ensure the redirect URI "${getRedirectUri()}" is configured in your NinjaOne OAuth application settings.`;
    }
    
    return failureRedirect('ninjaone_error', userFriendlyMessage);
  }

  // Validate required parameters
  if (!code || !state) {
    console.error('[NinjaOne Callback] Missing code or state in callback query parameters.', {
      hasCode: !!code,
      hasState: !!state,
      url: request.url,
    });
    
    // Check if this might be NinjaOne's error page being accessed directly
    if (request.url.includes('/ws/oauth/error')) {
      return failureRedirect('redirect_uri_mismatch', 
        'The redirect URI configured in NinjaOne does not match the application. ' +
        `Expected: ${getRedirectUri()}. Please update your NinjaOne OAuth application settings.`
      );
    }
    
    return failureRedirect('missing_params', 'Missing required OAuth parameters. Please try connecting again.');
  }

  let tenantId: string | null = null;
  let region: NinjaOneRegion = 'US';

  try {
    // 1. Validate and decode state parameter
    let decodedStatePayload: StatePayload;
    try {
      const stateJson = Buffer.from(state, 'base64url').toString('utf-8');
      decodedStatePayload = JSON.parse(stateJson);

      if (!decodedStatePayload.tenantId || !decodedStatePayload.csrf || !decodedStatePayload.region) {
        throw new Error('Invalid state payload structure.');
      }

      tenantId = decodedStatePayload.tenantId;
      region = decodedStatePayload.region;

      await assertTenantTierAccess(tenantId, TIER_FEATURES.ADVANCED_ASSETS);

      // Check state timeout
      const stateAge = Date.now() - decodedStatePayload.timestamp;
      if (stateAge > STATE_TIMEOUT_MS) {
        console.error(`[NinjaOne Callback] State expired for tenant ${tenantId}.`);
        return failureRedirect('state_expired', 'The authorization request has expired. Please try again.');
      }

      console.log(`[NinjaOne Callback] Decoded state for tenant ${tenantId}, region ${region}`);
    } catch (err) {
      console.error('[NinjaOne Callback] Failed to decode or parse state parameter:', err);
      return failureRedirect('invalid_state');
    }

    // 2. Verify the CSRF token against the value persisted when the connect
    // URL was generated (one-time use).
    const secretProvider = await getSecretProviderInstance();
    const expectedCsrf = await secretProvider.getTenantSecret(tenantId, 'ninjaone_oauth_state');
    if (!expectedCsrf || expectedCsrf !== decodedStatePayload.csrf) {
      console.error(`[NinjaOne Callback] CSRF state mismatch for tenant ${tenantId}.`);
      return failureRedirect('invalid_state', 'Authorization state could not be verified. Please try connecting again.');
    }
    await secretProvider.deleteTenantSecret(tenantId, 'ninjaone_oauth_state');

    console.log(`[NinjaOne Callback] Processing callback for tenant ${tenantId}`);
    const clientId = await secretProvider.getTenantSecret(tenantId, NINJAONE_CLIENT_ID_SECRET);
    const clientSecret = await secretProvider.getTenantSecret(tenantId, NINJAONE_CLIENT_SECRET_SECRET);

    if (!clientId || !clientSecret) {
      console.error(`[NinjaOne Callback] Missing NinjaOne credentials for tenant ${tenantId}.`);
      return failureRedirect('credentials_not_configured',
        'NinjaOne API credentials are not configured. Please save your Client ID and Client secret in settings before connecting.');
    }

    // 3. Exchange authorization code for tokens
    const instanceUrl = NINJAONE_REGIONS[region];
    const tokenUrl = `${instanceUrl}/oauth/token`;

    const tokenParams = new URLSearchParams({
      grant_type: 'authorization_code',
      code: code,
      redirect_uri: getRedirectUri(),
      client_id: clientId,
      client_secret: clientSecret,
    });

    console.log(`[NinjaOne Callback] Exchanging code for token for tenant ${tenantId}...`);

    const tokenResponse = await axios.post<NinjaOneOAuthTokenResponse>(
      tokenUrl,
      tokenParams.toString(),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
        },
        timeout: 15000,
      }
    );

    const {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: accessTokenExpiresIn,
    } = tokenResponse.data;

    if (!accessToken || !refreshToken) {
      console.error(`[NinjaOne Callback] Missing tokens in NinjaOne response for tenant ${tenantId}.`);
      return failureRedirect('token_exchange_failed', 'Failed to obtain access tokens from NinjaOne.');
    }

    console.log(`[NinjaOne Callback] Tokens received for tenant ${tenantId}.`);

    // 4. Calculate expiry timestamp
    const expiresAt = Date.now() + accessTokenExpiresIn * 1000;

    // 5. Store credentials
    const credentials: NinjaOneOAuthCredentials = {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: expiresAt,
      instance_url: instanceUrl,
    };

    await secretProvider.setTenantSecret(
      tenantId,
      NINJAONE_CREDENTIALS_SECRET,
      JSON.stringify(credentials)
    );

    console.log(`[NinjaOne Callback] Successfully stored NinjaOne credentials for tenant ${tenantId}, region ${region}.`);

    // 6. Generate webhook secret for this integration
    const webhookSecret = generateWebhookSecret();

    const connectedAt = new Date().toISOString();

    // 7. Create or update the rmm_integrations record
    // Use runWithTenant since this is an OAuth callback without a session
    const integrationId = await runWithTenant(tenantId, async () => {
      const { knex } = await createTenantKnex();
      const db = tenantDb(knex, tenantId);

      // Check if integration already exists
      const existingIntegration = await db.table('rmm_integrations')
        .where({ provider: 'ninjaone' })
        .first();

      if (existingIntegration) {
        // Parse existing settings - handle both string and object cases
        let existingSettings = {};
        if (existingIntegration.settings) {
          if (typeof existingIntegration.settings === 'string') {
            try {
              existingSettings = JSON.parse(existingIntegration.settings);
            } catch (e) {
              console.warn('[NinjaOne Callback] Failed to parse existing settings, using empty object:', e);
              existingSettings = {};
            }
          } else if (typeof existingIntegration.settings === 'object') {
            existingSettings = existingIntegration.settings;
          }
        }

        // Update existing integration
        await db.table('rmm_integrations')
          .where({ provider: 'ninjaone' })
          .update({
            instance_url: instanceUrl,
            is_active: true,
            connected_at: knex.fn.now(),
            sync_status: 'pending',
            sync_error: null,
            settings: JSON.stringify({
              region,
              webhookSecret,
              ...existingSettings,
            }),
            updated_at: knex.fn.now(),
          });
        console.log(`[NinjaOne Callback] Updated existing integration for tenant ${tenantId}.`);
        return existingIntegration.integration_id as string;
      } else {
        // Create new integration record
        await db.table('rmm_integrations').insert({
          tenant: tenantId,
          provider: 'ninjaone',
          instance_url: instanceUrl,
          is_active: true,
          connected_at: knex.fn.now(),
          sync_status: 'pending',
          settings: JSON.stringify({ region, webhookSecret }),
        });
        console.log(`[NinjaOne Callback] Created new integration for tenant ${tenantId}.`);

        const createdIntegration = await db.table('rmm_integrations')
          .where({ provider: 'ninjaone' })
          .first();
        return createdIntegration?.integration_id as string | undefined;
      }
    });

    // 7b. Emit workflow v2 integration connection event (best-effort)
    if (integrationId) {
      try {
        await clearNinjaOneReconnectRequiredState(tenantId, integrationId);
        await scheduleNinjaOneProactiveRefresh({
          tenantId,
          integrationId,
          expiresAtMs: expiresAt,
          source: 'oauth_connected',
        });
      } catch (scheduleError) {
        console.warn('[NinjaOne Callback] Failed to schedule proactive token refresh', scheduleError);
      }

      try {
        await publishWorkflowEvent({
          eventType: 'INTEGRATION_CONNECTED',
          payload: buildIntegrationConnectedPayload({
            integrationId,
            provider: 'ninjaone',
            connectionId: integrationId,
            connectedAt,
          }),
          ctx: {
            tenantId,
            actor: { actorType: 'SYSTEM' },
            occurredAt: connectedAt,
          },
          idempotencyKey: `integration_connected:${tenantId}:${integrationId}:${decodedStatePayload.timestamp}`,
        });
      } catch (publishError) {
        console.warn('[NinjaOne Callback] Failed to publish workflow INTEGRATION_CONNECTED event', publishError);
      }
    }

    // Converge the per-integration alert polling job immediately so a fresh
    // connection starts polling without waiting for the periodic reconciler.
    try {
      const { reconcileRmmPollingSchedules } = await import(
        '@alga-psa/jobs/handlers/rmmAlertPollingHandlers'
      );
      const { initializeJobRunner } = await import('server/src/lib/jobs/initializeJobRunner');
      await reconcileRmmPollingSchedules(await initializeJobRunner());
    } catch (scheduleError) {
      console.warn('[NinjaOne Callback] Failed to converge alert polling schedule (reconciler will catch up)', scheduleError);
    }

    // 8. Register webhook with NinjaOne
    // This is done after storing credentials so the client can authenticate.
    // A failure keeps the connection and is reported on the redirect.
    let webhookFailure: NinjaOneWebhookFailureReason | null = null;
    try {
      const client = new NinjaOneClient({ tenantId, instanceUrl });
      const webhookResult = await registerNinjaOneWebhook(client, tenantId, webhookSecret);

      if (webhookResult.success) {
        console.log(`[NinjaOne Callback] Webhook registered successfully for tenant ${tenantId}.`);

        // Update integration settings with webhook registration timestamp
        await runWithTenant(tenantId, async () => {
          const { knex } = await createTenantKnex();
          const db = tenantDb(knex, tenantId);
          const integration = await db.table('rmm_integrations')
            .where({ provider: 'ninjaone' })
            .first();

          if (integration) {
            // Parse settings - handle both string and object cases
            let settings: Record<string, any> = {};
            if (integration.settings) {
              if (typeof integration.settings === 'string') {
                try {
                  settings = JSON.parse(integration.settings);
                } catch (e) {
                  console.warn('[NinjaOne Callback] Failed to parse integration settings, using empty object:', e);
                  settings = {};
                }
              } else if (typeof integration.settings === 'object') {
                settings = integration.settings as Record<string, any>;
              }
            }
            settings.webhookRegisteredAt = new Date().toISOString();
            settings.webhookSecret = webhookSecret;

            await db.table('rmm_integrations')
              .where({ provider: 'ninjaone' })
              .update({
                settings: JSON.stringify(settings),
                updated_at: knex.fn.now(),
              });
          }
        });
      } else {
        // Log warning but don't fail the connection
        webhookFailure = webhookResult.reason ?? 'registration_failed';
        console.warn(`[NinjaOne Callback] Failed to register webhook for tenant ${tenantId}: ${webhookResult.error}`);
      }
    } catch (webhookError) {
      // Log error but don't fail the connection
      webhookFailure = 'registration_failed';
      console.error(`[NinjaOne Callback] Error registering webhook for tenant ${tenantId}:`, webhookError);
    }

    // 9. Redirect to success page
    return successRedirect(webhookFailure);

  } catch (error: unknown) {
    console.error(`[NinjaOne Callback] Error during processing for tenant ${tenantId || 'UNKNOWN'}:`, error);

    // Log detailed error info
    if (axios.isAxiosError(error)) {
      console.error('[NinjaOne Callback] Axios error details:', {
        message: error.message,
        code: error.code,
        status: error.response?.status,
        data: error.response?.data,
      });
    } else if (error instanceof Error) {
      console.error('[NinjaOne Callback] Error details:', {
        message: error.message,
        stack: error.stack,
      });
    }

    const errorCode = axios.isAxiosError(error) && error.response?.data?.error
      ? error.response.data.error
      : 'callback_processing_error';
    const errorMessage = 'NinjaOne connection failed. Check the integration settings and try again.';

    return failureRedirect(errorCode, errorMessage);
  }
}
