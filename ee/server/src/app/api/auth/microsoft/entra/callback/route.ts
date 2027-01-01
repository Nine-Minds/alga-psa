import axios from 'axios';
import { NextRequest, NextResponse } from 'next/server';
import { getMicrosoftTokenUrl } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import {
  classifyMicrosoftOAuthFailure,
  classifySafeMicrosoftOAuthFailure,
  extractRedirectUriFromDescription,
  MICROSOFT_OAUTH_FAILURE_ERROR_CODES,
  toSafeMicrosoftOAuthFailure,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { hasPermission } from '@alga-psa/auth/rbac';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { resolveEntraCallbackUrl } from '@alga-psa/shared/services/entra/entraCallbackUrl';
import {
  consumeEntraDirectOAuthNonce,
  verifyEntraDirectOAuthState,
} from '@alga-psa/integrations/utils/oauth/entraDirectOAuthState';
import { resolveMicrosoftCredentialsForTenant } from '@ee/lib/integrations/entra/auth/microsoftCredentialResolver';
import {
  getEntraDirectTokenSet,
  saveEntraDirectTokenSet,
  clearEntraDirectTokenSet,
} from '@ee/lib/integrations/entra/auth/tokenStore';
import { clearEntraCippCredentials } from '@ee/lib/integrations/entra/providers/cipp/cippSecretStore';
import { ENTRA_DIRECT_SCOPE_STRING } from '@ee/lib/integrations/entra/auth/directScopes';
import {
  isFailedEntraDirectProbe,
  probeEntraDirectAccess,
} from '@ee/lib/integrations/entra/providers/direct/directProbe';

export const dynamic = 'force-dynamic';

// The Entra surface has its own route; the callback lands the operator back on
// the screen they left rather than on the integrations index.
const ENTRA_SETTINGS_PATH = '/msp/settings/integrations/entra';

function entraSettingsUrl(): URL {
  return new URL(ENTRA_SETTINGS_PATH, process.env.NEXTAUTH_URL || 'http://localhost:3000');
}

function failureRedirect(errorCode: string, message?: string, redirectUri?: string | null): NextResponse {
  const url = entraSettingsUrl();
  url.searchParams.set('entra_status', 'failure');
  url.searchParams.set('error', errorCode);
  if (message) {
    url.searchParams.set('message', message);
  }
  // AADSTS50011: the page names the exact URI that must be registered.
  if (redirectUri) {
    url.searchParams.set('redirect_uri', redirectUri);
  }
  return NextResponse.redirect(url);
}

function successRedirect(): NextResponse {
  const url = entraSettingsUrl();
  url.searchParams.set('entra_status', 'success');
  return NextResponse.redirect(url);
}

export async function GET(request: NextRequest) {
  const code = request.nextUrl.searchParams.get('code');
  const stateRaw = request.nextUrl.searchParams.get('state');
  const oauthError = request.nextUrl.searchParams.get('error');
  const oauthErrorDescription = request.nextUrl.searchParams.get('error_description');

  if (oauthError) {
    console.error('[Entra OAuth] Provider returned an OAuth error', {
      error: oauthError,
      errorDescription: oauthErrorDescription,
    });
    const redirectKind = classifyMicrosoftOAuthFailure({ error: oauthError, errorDescription: oauthErrorDescription });
    if (redirectKind) {
      return failureRedirect(
        MICROSOFT_OAUTH_FAILURE_ERROR_CODES[redirectKind],
        'Unable to complete Microsoft Entra connection.',
        redirectKind === 'redirect_uri_mismatch'
          ? extractRedirectUriFromDescription(oauthErrorDescription)
          : null
      );
    }
    return failureRedirect(oauthError, 'Unable to complete Microsoft Entra connection.');
  }

  if (!code || !stateRaw) {
    return failureRedirect('missing_params', 'Missing required OAuth callback parameters.');
  }

  // The state must be signed and unexpired; a plain base64 JSON blob is forgeable.
  const verified = await verifyEntraDirectOAuthState(stateRaw);
  if (!verified) {
    return failureRedirect('invalid_state', 'OAuth state payload is invalid or expired.');
  }

  // Single use: atomically consume the nonce so a state cannot be replayed.
  if (!(await consumeEntraDirectOAuthNonce(verified.nonce))) {
    return failureRedirect('replayed_state', 'This authorization has already been used. Please retry.');
  }

  // The callback must be completed by the same authenticated user and tenant
  // that initiated the flow.
  const sessionUser = await getCurrentUser();
  if (!sessionUser?.tenant) {
    return failureRedirect('session_expired', 'Your session has expired. Please sign in and retry.');
  }
  if (sessionUser.tenant !== verified.tenant) {
    return failureRedirect('tenant_mismatch', 'Your session does not match the requested tenant.');
  }
  if (!sessionUser.user_id || sessionUser.user_id !== verified.userId) {
    return failureRedirect('user_mismatch', 'This authorization was started by a different user.');
  }

  // Re-check authorization immediately before changing credentials/connection rows.
  if (!(await hasPermission(sessionUser as any, 'system_settings', 'update'))) {
    return failureRedirect('forbidden', 'You do not have permission to configure the Entra integration.');
  }

  // Derive the redirect URI server-side; it must equal the one bound in the state.
  const redirectUri = await resolveEntraCallbackUrl(await getSecretProviderInstance());
  if (new URL(redirectUri).toString() !== verified.redirectUri) {
    return failureRedirect('invalid_state', 'OAuth redirect URI does not match this deployment.');
  }

  // Record the verified session user, never an identity carried in the state.
  const state = { tenant: verified.tenant, userId: sessionUser.user_id, redirectUri };

  const credentials = await resolveMicrosoftCredentialsForTenant(state.tenant);
  if (!credentials) {
    return failureRedirect('missing_profile_binding', 'Select the Microsoft app registration to use for Entra, then reconnect.');
  }
  if (credentials.clientId !== verified.clientId) {
    return failureRedirect('invalid_state', 'The Microsoft app registration changed since authorization started. Please retry.');
  }

  try {
    const tokenParams = new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: state.redirectUri,
      scope: ENTRA_DIRECT_SCOPE_STRING,
    });

    const tokenResponse = await axios.post(
      getMicrosoftTokenUrl('common'),
      tokenParams.toString(),
      {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      }
    );

    const accessToken = tokenResponse.data?.access_token as string | undefined;
    const refreshToken = tokenResponse.data?.refresh_token as string | undefined;
    const expiresIn = tokenResponse.data?.expires_in as number | undefined;
    const scope = tokenResponse.data?.scope as string | undefined;

    if (!accessToken || !refreshToken || !expiresIn) {
      return failureRedirect('token_exchange_failed', 'Token exchange response missing required fields.');
    }

    // Validate before persisting anything, and validate without side effects.
    // A successful token exchange only proves the operator signed in; it says
    // nothing about whether the consented permissions can read the managed
    // tenant list every later sync depends on. Persisting first would leave a
    // row claiming 'connected' with a last_validated_at stamp on a connection
    // that can never work — and would have already replaced whatever
    // connection the tenant had. The probe takes the candidate token as an
    // argument and records nothing, so a rejected token leaves no trace at
    // all: no stored token set, no disconnected predecessor, no new row.
    const probe = await probeEntraDirectAccess(accessToken);
    if (isFailedEntraDirectProbe(probe)) {
      console.error('[Entra OAuth] Direct connection rejected before persisting', {
        code: probe.code,
        status: probe.status,
        detail: probe.detail,
      });
      return failureRedirect(probe.code, probe.error);
    }

    // The new row's token_secret_ref has to resolve to something, so the token
    // set is written first — but there is one slot per tenant, so writing it
    // overwrites whatever Direct connection the tenant already had. Hold the
    // predecessor: if the swap below fails, it goes back.
    const previousTokenSet = await getEntraDirectTokenSet(state.tenant).catch(() => null);

    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    await saveEntraDirectTokenSet(state.tenant, {
      accessToken,
      refreshToken,
      expiresAt,
      scope: scope || null,
    });

    // Retiring the old connection and recording the new one is one swap, not
    // two writes: a failure between them would leave the tenant disconnected
    // from a connection that still works.
    try {
      await runWithTenant(state.tenant, async () => {
        const { knex } = await createTenantKnex();
        await withTransaction(knex, async (trx) => {
          const now = trx.fn.now();
          const db = tenantDb(trx, state.tenant);

          await db.table('entra_partner_connections')
            .where({ is_active: true })
            .update({
              is_active: false,
              status: 'disconnected',
              disconnected_at: now,
              updated_at: now,
            });

          await db.table('entra_partner_connections').insert({
            tenant: state.tenant,
            connection_type: 'direct',
            status: 'connected',
            is_active: true,
            token_secret_ref: 'entra_direct',
            connected_at: now,
            disconnected_at: null,
            last_validated_at: now,
            last_validation_error: trx.raw(`'{}'::jsonb`),
            created_by: state.userId,
            updated_by: state.userId,
            created_at: now,
            updated_at: now,
          });
        });
      });
    } catch (swapError: unknown) {
      if (previousTokenSet) {
        await saveEntraDirectTokenSet(state.tenant, previousTokenSet).catch(() => undefined);
      } else {
        await clearEntraDirectTokenSet(state.tenant).catch(() => undefined);
      }
      throw swapError;
    }

    // Only now is the CIPP credential stale. Until the swap committed, it was
    // still backing the tenant's active connection, and a cancelled consent or
    // a rejected probe had to leave it working.
    await clearEntraCippCredentials(state.tenant).catch((error: unknown) => {
      console.error('[Entra OAuth] Failed to clear superseded CIPP credentials', error);
    });

    return successRedirect();
  } catch (error: unknown) {
    // Never log the raw error: for a failed token exchange it is an axios error
    // whose `config.data` is the token request body, including client_secret.
    const safeFailure = toSafeMicrosoftOAuthFailure(error);
    console.error('[Entra OAuth] Failed to complete callback:', {
      status: safeFailure.status,
      error: safeFailure.error,
      errorCodes: safeFailure.errorCodes,
      errorDescription: safeFailure.errorDescription,
      traceId: safeFailure.traceId,
      correlationId: safeFailure.correlationId,
      message: safeFailure.status ? undefined : (safeFailure.message ?? (error instanceof Error ? error.message : undefined)),
    });
    const failureKind = classifySafeMicrosoftOAuthFailure(safeFailure);
    if (failureKind) {
      return failureRedirect(
        MICROSOFT_OAUTH_FAILURE_ERROR_CODES[failureKind],
        'Unable to complete Microsoft Entra connection.',
        failureKind === 'redirect_uri_mismatch'
          ? extractRedirectUriFromDescription(safeFailure.errorDescription) ?? state.redirectUri
          : null
      );
    }
    return failureRedirect('callback_error', 'Unable to complete Microsoft Entra connection.');
  }
}
