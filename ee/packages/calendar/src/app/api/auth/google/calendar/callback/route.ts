import { NextRequest, NextResponse } from 'next/server';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { createTenantKnex, runWithTenant, tenantDb } from '@alga-psa/db';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import { GoogleCalendarAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter';
import { consumeCalendarOAuthState } from '../../../../../../lib/utils/calendar/oauthStateStore';
import { decodeCalendarState } from '../../../../../../lib/utils/calendar/oauthHelpers';
import { TIER_FEATURES, FEATURE_MINIMUM_TIER, TIER_LABELS, resolveTier, tierHasFeature, type CalendarProviderConfig } from '@alga-psa/types';
import { getAdminConnection } from '@alga-psa/db/admin';
import axios from 'axios';
import { renderOpenerCallbackPage } from '@alga-psa/shared/lib/oauth/openerMessaging';
import { assertCalendarProviderStillBound, authorizeCalendarCallback } from '../../../../../../lib/utils/calendar/callbackBinding';
import { CalendarCallbackError, redactSecrets, toSafeCalendarCallbackFailure } from '../../../../../../lib/utils/calendar/callbackErrors';
import { resolveCalendarRedirectUri } from '../../../../../../lib/utils/calendar/redirectUri';

export const dynamic = 'force-dynamic';

/**
 * Google Calendar OAuth callback endpoint
 * Handles the authorization code exchange for access and refresh tokens
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');
    const errorDescription = searchParams.get('error_description');

    // Status-only page: OAuth tokens stay server-side and never reach the opener.
    const respondWithPostMessage = (payload: any) =>
      new NextResponse(
        renderOpenerCallbackPage({ title: 'Google Calendar OAuth Callback', message: payload }),
        { status: 200, headers: { 'Content-Type': 'text/html' } }
      );

    // Handle OAuth errors
    if (error) {
      // The provider's redirect is free text: keep this request's code and state out of it.
      const safeError = redactSecrets(error, [code, state]);
      const safeDescription = redactSecrets(errorDescription ?? '', [code, state]);
      console.error('Google Calendar OAuth error:', safeError, safeDescription);
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: safeError,
        errorDescription: safeDescription
      });
    }

    // Validate required parameters
    if (!code || !state) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'missing_parameters',
        errorDescription: 'Authorization code or state parameter is missing'
      });
    }

    // Parse state to get tenant and other info
    const decodedState = decodeCalendarState(state);
    if (!decodedState) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'invalid_state',
        errorDescription: 'Invalid state parameter'
      });
    }

    if (!decodedState.timestamp || Date.now() - decodedState.timestamp > 10 * 60 * 1000) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'invalid_state',
        errorDescription: 'OAuth state expired'
      });
    }

    const storedState = await consumeCalendarOAuthState(decodedState.nonce);
    if (!storedState) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'invalid_state',
        errorDescription: 'OAuth state invalid or already used'
      });
    }

    if (
      storedState.tenant !== decodedState.tenant ||
      storedState.provider !== decodedState.provider ||
      storedState.provider !== 'google'
    ) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'invalid_state',
        errorDescription: 'OAuth state mismatch'
      });
    }

    if (
      (storedState.calendarProviderId || decodedState.calendarProviderId) &&
      storedState.calendarProviderId !== decodedState.calendarProviderId
    ) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'invalid_state',
        errorDescription: 'OAuth state provider mismatch'
      });
    }

    const stateData = storedState;

    // Before any token exchange: same signed-in user, still the provider's owner.
    const binding = await authorizeCalendarCallback(stateData);
    if (binding.ok === false) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: binding.error,
        errorDescription: binding.description,
      });
    }

    // Tier gate: EE calendar requires INTEGRATIONS feature
    {
      const knex = await getAdminConnection();
      const tenantRecord = await tenantDb(knex, stateData.tenant).table('tenants')
        .select('plan')
        .first();
      const { tier } = resolveTier(tenantRecord?.plan);
      if (!tierHasFeature(tier, TIER_FEATURES.INTEGRATIONS)) {
        const requiredLabel = TIER_LABELS[FEATURE_MINIMUM_TIER[TIER_FEATURES.INTEGRATIONS] as keyof typeof TIER_LABELS];
        return respondWithPostMessage({
          type: 'oauth-callback',
          provider: 'google',
          resource: 'calendar',
          success: false,
          error: 'tier_access_denied',
          errorDescription: `This feature requires the ${requiredLabel} plan or higher.`,
        });
      }
    }

    // Get OAuth client credentials
    const secretProvider = await getSecretProviderInstance();
    let clientId: string | null = null;
    let clientSecret: string | null = null;
    let projectId: string | null = null;

    // Google is always tenant-owned (CE and EE): do not fall back to app-level secrets.
    clientId =
      (await secretProvider.getTenantSecret(stateData.tenant, 'google_calendar_client_id')) ||
      (await secretProvider.getTenantSecret(stateData.tenant, 'google_client_id')) ||
      null;
    clientSecret =
      (await secretProvider.getTenantSecret(stateData.tenant, 'google_calendar_client_secret')) ||
      (await secretProvider.getTenantSecret(stateData.tenant, 'google_client_secret')) ||
      null;
    projectId =
      (await secretProvider.getTenantSecret(stateData.tenant, 'google_project_id')) ||
      (await secretProvider.getTenantSecret(stateData.tenant, 'google_calendar_project_id')) ||
      null;
    
    const redirectUri = await resolveCalendarRedirectUri({
      tenant: stateData.tenant,
      provider: 'google',
      secretProvider,
      requestedRedirectUri: stateData.redirectUri
    });

    if (!clientId || !clientSecret) {
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'configuration_error',
        errorDescription: 'OAuth credentials not configured'
      });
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
      const expiresAt = new Date(Date.now() + expires_in * 1000);

      // Save provider configuration and tokens
      if (stateData.tenant && stateData.calendarProviderId) {
        await runWithTenant(stateData.tenant, async () => {
          const { knex } = await createTenantKnex();
          const providerService = new CalendarProviderService();

          // Fetch existing provider to get user_id
          const existingProvider = await providerService.getProvider(stateData.calendarProviderId!, stateData.tenant);
          if (!existingProvider) {
            throw new CalendarCallbackError('invalid_state', 'Calendar provider not found');
          }

          // Get user's calendars
          const tempConfig: CalendarProviderConfig = {
            id: stateData.calendarProviderId!,
            tenant: stateData.tenant!,
            user_id: existingProvider.user_id,
            name: 'Temp',
            provider_type: 'google' as const,
            calendar_id: 'primary',
            active: true,
            sync_direction: 'bidirectional' as const,
            connection_status: 'configuring' as const,
            provider_config: {
              clientId,
              clientSecret,
              projectId: projectId || '',
              redirectUri,
              accessToken: access_token,
              refreshToken: refresh_token,
              tokenExpiresAt: expiresAt.toISOString()
            },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };

          const adapter = new GoogleCalendarAdapter(tempConfig);
          await adapter.connect();
          const calendars = await adapter.listCalendars();
          const primaryCalendar = calendars.find(c => c.primary) || calendars[0];

          if (!primaryCalendar) {
            throw new CalendarCallbackError('token_exchange_failed', 'No calendars found for user');
          }

          await assertCalendarProviderStillBound(stateData);

          // Update provider with tokens and calendar ID
          await providerService.updateProvider(stateData.calendarProviderId!, stateData.tenant, {
            calendarId: primaryCalendar.id,
            vendorConfig: {
              client_id: clientId,
              client_secret: clientSecret,
              project_id: projectId || null,
              redirect_uri: redirectUri,
              access_token: access_token,
              refresh_token: refresh_token || null,
              token_expires_at: expiresAt.toISOString(),
              calendar_id: primaryCalendar.id
            }
          });

          // Update provider status
          await providerService.updateProviderStatus(stateData.calendarProviderId!, {
            status: 'connected',
            errorMessage: null
          });

          // Register webhook subscription for calendar change callbacks (best-effort)
          try {
            await adapter.registerWebhookSubscription();
          } catch (webhookError: any) {
            console.warn('⚠️ Failed to register Google Calendar webhook subscription:', webhookError.message);
          }

          console.log(`✅ Google Calendar provider configured successfully: ${stateData.calendarProviderId}`);
        });
      }

      // Return success
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: true,
        providerId: stateData.calendarProviderId
      });
    } catch (error: any) {
      const failure = toSafeCalendarCallbackFailure(error);
      const providerDescription = redactSecrets(error?.response?.data?.error_description, [clientSecret, code]);
      console.error('Google Calendar OAuth token exchange error:', failure);
      return respondWithPostMessage({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: error instanceof CalendarCallbackError ? error.code : 'token_exchange_failed',
        errorDescription:
          error instanceof CalendarCallbackError
            ? error.message
            : providerDescription || 'Failed to complete calendar authorization'
      });
    }
  } catch (error: any) {
    console.error('Google Calendar OAuth callback error:', toSafeCalendarCallbackFailure(error));
    return new NextResponse(
      JSON.stringify({
        type: 'oauth-callback',
        provider: 'google',
        resource: 'calendar',
        success: false,
        error: 'internal_error',
        errorDescription: 'Internal server error'
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      }
    );
  }
}
