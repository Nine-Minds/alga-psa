import axios from 'axios';
import { getMicrosoftTokenUrl } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import {
  classifySafeMicrosoftOAuthFailure,
  extractAadstsCode,
  formatMicrosoftOAuthFailureForMailboxFlow,
  toSafeMicrosoftOAuthFailure,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import {
  EntraOperatorError,
  classifyDirectTransportError,
  directConnectivityGuidance,
  safeOAuthErrorCode,
} from '../entraOperatorError';
import { resolveMicrosoftCredentialsForTenant } from './microsoftCredentialResolver';
import {
  getEntraDirectRefreshToken,
  saveEntraDirectRefreshToken,
  saveEntraDirectTokenSet,
} from './tokenStore';
import { ENTRA_DIRECT_SCOPE_STRING } from './directScopes';

const TOKEN_REFRESH_TIMEOUT_MS = 20_000;

export interface RefreshDirectTokenResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  scope: string | null;
}

export interface RefreshDirectTokenOptions {
  /** Cancellation/deadline signal, used by diagnostics; sync callers omit it. */
  signal?: AbortSignal;
  /** Request timeout in milliseconds; sync callers omit it. */
  timeoutMs?: number;
}

async function refreshEntraDirectTokenForAuthority(
  tenant: string,
  authorityTenant = 'common',
  persistAccessToken = true,
  options: RefreshDirectTokenOptions = {}
): Promise<RefreshDirectTokenResult> {
  const credentials = await resolveMicrosoftCredentialsForTenant(tenant);

  if (!credentials) {
    throw new EntraOperatorError('credential-missing', 'Select the Microsoft app registration to use for Entra, then reconnect.');
  }

  const refreshToken = await getEntraDirectRefreshToken(tenant);

  if (!refreshToken) {
    throw new EntraOperatorError('credential-missing', 'No direct Entra refresh token is stored for this tenant. Reconnect Microsoft Entra and retry.');
  }

  const tokenParams = new URLSearchParams({
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: ENTRA_DIRECT_SCOPE_STRING,
  });

  let response;
  try {
    response = await axios.post(
      getMicrosoftTokenUrl(authorityTenant),
      tokenParams.toString(),
      {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        signal: options.signal,
        timeout: options.timeoutMs ?? TOKEN_REFRESH_TIMEOUT_MS,
      }
    );
  } catch (error: unknown) {
    // A revoked or expired grant is the most common way a working connection
    // stops working, and it is the one an operator can fix. Left as the raw
    // axios error it reaches the run history as "Request failed with status
    // code 400", which names neither the cause nor the remedy.
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const data = (error.response?.data ?? {}) as {
        error?: string;
        suberror?: string;
      };
      const oauthError = safeOAuthErrorCode(data.error);
      const suberror = safeOAuthErrorCode(data.suberror);
      if (status === 400 || status === 401 || status === 403) {
        // The bare OAuth error ("invalid_grant") does not discriminate between
        // the failure modes an operator must tell apart: a revoked grant
        // (reconnect fixes it), missing admin consent in the managed tenant
        // (AADSTS65001/consent_required — reconnecting changes nothing), or a
        // conditional-access/MFA demand from that tenant (AADSTS50076/50079).
        // Surface Microsoft's suberror and AADSTS code so the run history says
        // which one this is.
        // Microsoft also reports the code in `error_codes`, which can be the
        // only place it appears; the description is checked first.
        const safeFailure = toSafeMicrosoftOAuthFailure(error);
        const failureKind = classifySafeMicrosoftOAuthFailure(safeFailure);
        const mappedCode = extractAadstsCode({
          errorCodes: safeFailure.errorCodes,
          errorDescription: safeFailure.errorDescription,
        });
        const firstErrorCode = safeFailure.errorCodes?.find((code) => /^\d{3,8}$/.test(String(code)));
        const aadsts =
          /\bAADSTS\d{3,8}\b/.exec(safeFailure.errorDescription ?? '')?.[0] ??
          (mappedCode ? `AADSTS${mappedCode}` : undefined) ??
          (firstErrorCode ? `AADSTS${firstErrorCode}` : undefined);
        const detail = [oauthError, suberror, aadsts].filter(Boolean).join(', ');
        const consentDenied =
          oauthError === 'consent_required' || suberror === 'consent_required' || aadsts === 'AADSTS65001';
        // Thrown as EntraOperatorError so entraRouteErrorMessage lets it reach
        // the operator: as a plain Error the preflight/API routes collapse it
        // to their generic fallback, and only the worker's run history keeps
        // the real reason.
        const credentialError = new EntraOperatorError(
          'credential-rejected',
          failureKind && !consentDenied
            // Mapped AADSTS code: same `<code>: <message>` text the OAuth
            // callbacks store (the Entra-specific copy is client-side i18n).
            ? formatMicrosoftOAuthFailureForMailboxFlow(failureKind)
            : 'Microsoft rejected the stored credentials for this connection'
              + (detail ? ` (${detail})` : '')
              + (consentDenied
                ? '. The app has not been granted admin consent in the managed tenant — grant consent there, then retry; reconnecting will not help.'
                : '. Reconnect Microsoft Entra to resume syncing.')
        );
        // Preserve structured Microsoft metadata for diagnostics without
        // changing the operator-facing message or existing callers.
        Object.assign(credentialError, {
          status,
          oauthError: oauthError ?? null,
          suberror: suberror ?? null,
          aadstsCode: aadsts ?? null,
          requestId: error.response?.headers?.['request-id'],
        });
        throw credentialError;
      }
      if (status === 429 || (status && status >= 500 && status <= 599)) {
        throw Object.assign(
          new EntraOperatorError(
            'token-refresh-failed',
            `Microsoft could not refresh the Entra access token (HTTP ${status}). Try again in a moment.`
          ),
          { status, requestId: error.response?.headers?.['request-id'] }
        );
      }
    }
    const transport = classifyDirectTransportError(error);
    if (transport === 'timeout') {
      throw new EntraOperatorError('timeout', 'Microsoft sign-in timed out while refreshing the Entra access token. Try again in a moment.');
    }
    if (transport) {
      throw new EntraOperatorError(
        'unreachable',
        `Microsoft sign-in could not be reached to refresh the Entra access token. ${directConnectivityGuidance(transport, 'Microsoft sign-in')}`
      );
    }
    throw error;
  }

  const accessToken: unknown = response.data?.access_token;
  const rotatedToken: unknown = response.data?.refresh_token;
  const rawExpiresIn: unknown = response.data?.expires_in;
  const expiresIn = typeof rawExpiresIn === 'number' || typeof rawExpiresIn === 'string'
    ? Number(rawExpiresIn)
    : NaN;
  const scope = typeof response.data?.scope === 'string' ? response.data.scope || null : null;
  const expiry = new Date(Date.now() + expiresIn * 1000);

  if (typeof accessToken !== 'string' || !accessToken.trim() || expiresIn <= 0 || !Number.isFinite(expiry.getTime())) {
    throw new EntraOperatorError(
      'token-refresh-failed',
      'Microsoft returned an incomplete Entra token response. Reconnect Microsoft Entra and retry.'
    );
  }

  const newRefreshToken = typeof rotatedToken === 'string' && rotatedToken.trim() ? rotatedToken : refreshToken;
  const expiresAt = expiry.toISOString();

  if (persistAccessToken) {
    await saveEntraDirectTokenSet(tenant, {
      accessToken,
      refreshToken: newRefreshToken,
      expiresAt,
      scope,
    });
  } else if (newRefreshToken !== refreshToken) {
    await saveEntraDirectRefreshToken(tenant, newRefreshToken);
  }

  return {
    accessToken,
    refreshToken: newRefreshToken,
    expiresAt,
    scope,
  };
}

export async function refreshEntraDirectToken(
  tenant: string,
  options: RefreshDirectTokenOptions = {}
): Promise<RefreshDirectTokenResult> {
  return refreshEntraDirectTokenForAuthority(tenant, 'common', true, options);
}

export async function refreshEntraDirectAccessTokenForTenant(
  tenant: string,
  authorityTenant: string,
  options: RefreshDirectTokenOptions = {}
): Promise<RefreshDirectTokenResult> {
  return refreshEntraDirectTokenForAuthority(tenant, authorityTenant, false, options);
}
