/**
 * Maps Microsoft identity-platform OAuth rejections (AADSTS codes) to specific,
 * actionable messages, and reduces axios/token-endpoint failures to a log-safe
 * shape. A raw axios error carries `config.data` — the urlencoded token request
 * body including `client_secret` — so it must never be logged directly.
 */

import { MICROSOFT_EMAIL_CALLBACK_PATH } from './microsoftRedirectUris';

/** Computes the stored expiry only when it is representable and still in the future. */
export function getMicrosoftTokenExpiry(
  expiresInSeconds: unknown,
  nowMs: number,
  bufferSeconds = 0,
): Date | null {
  if (typeof expiresInSeconds !== 'number' || !Number.isFinite(expiresInSeconds) ||
      expiresInSeconds <= bufferSeconds) {
    return null;
  }

  const expiresAt = new Date(nowMs + (expiresInSeconds - bufferSeconds) * 1000);
  return expiresAt.getTime() > nowMs ? expiresAt : null;
}

export type MicrosoftOAuthFailureKind =
  | 'single_tenant_app' // AADSTS50194
  | 'app_not_in_directory' // AADSTS700016
  | 'user_wrong_directory' // AADSTS50020
  | 'redirect_uri_mismatch' // AADSTS50011
  | 'invalid_client_secret' // AADSTS7000215
  | 'expired_client_secret' // AADSTS7000222
  | 'admin_consent_required'; // error=consent_required, AADSTS65001, AADSTS90094, interaction_required + admin/consent description

export interface MicrosoftOAuthFailureInput {
  error?: string | null;
  errorDescription?: string | null;
  errorCodes?: ReadonlyArray<number | string> | null;
}

const CODE_TO_KIND: Record<number, MicrosoftOAuthFailureKind> = {
  50194: 'single_tenant_app',
  700016: 'app_not_in_directory',
  50020: 'user_wrong_directory',
  50011: 'redirect_uri_mismatch',
  7000215: 'invalid_client_secret',
  7000222: 'expired_client_secret',
  65001: 'admin_consent_required',
  90094: 'admin_consent_required',
};

export function extractAadstsCode(input: MicrosoftOAuthFailureInput): number | null {
  for (const raw of input.errorCodes ?? []) {
    const n = Number(raw);
    if (Number.isInteger(n) && CODE_TO_KIND[n]) return n;
  }
  const match = /AADSTS(\d{3,6})/i.exec(input.errorDescription || '');
  if (match) {
    const n = Number(match[1]);
    if (CODE_TO_KIND[n]) return n;
  }
  return null;
}

export function classifyMicrosoftOAuthFailure(
  input: MicrosoftOAuthFailureInput
): MicrosoftOAuthFailureKind | null {
  const code = extractAadstsCode(input);
  if (code) return CODE_TO_KIND[code];
  // The authorize redirect reports a missing grant as a bare OAuth error.
  const error = (input.error || '').toLowerCase();
  if (error === 'consent_required') return 'admin_consent_required';
  // `interaction_required` alone just means "the user must sign in again"; it is
  // a consent failure only when the description says the grant needs approval.
  if (error === 'interaction_required' && /admin|consent/i.test(input.errorDescription || '')) {
    return 'admin_consent_required';
  }
  return null;
}

/** Pulls the redirect URI Microsoft names in an AADSTS50011 description. */
export function extractRedirectUriFromDescription(description?: string | null): string | null {
  const match = /redirect URI '([^']+)'/i.exec(description || '');
  return match ? match[1] : null;
}

/**
 * Stable machine codes handed to the UI (Entra: `?error=`; email/calendar:
 * postMessage `error`). Distinct from the raw AADSTS number so they can be
 * mapped to i18n keys.
 */
export const MICROSOFT_OAUTH_FAILURE_ERROR_CODES: Record<MicrosoftOAuthFailureKind, string> = {
  single_tenant_app: 'aadsts_50194_single_tenant',
  app_not_in_directory: 'aadsts_700016_app_not_found',
  user_wrong_directory: 'aadsts_50020_wrong_directory',
  redirect_uri_mismatch: 'aadsts_50011_redirect_uri',
  invalid_client_secret: 'aadsts_7000215_invalid_secret',
  expired_client_secret: 'aadsts_7000222_expired_secret',
  // Stable UI code the Outlook Calendar connect form keys its pending state on.
  admin_consent_required: 'pending_admin_consent',
};

export function kindFromMicrosoftOAuthErrorCode(code: string | null | undefined): MicrosoftOAuthFailureKind | null {
  for (const [kind, value] of Object.entries(MICROSOFT_OAUTH_FAILURE_ERROR_CODES)) {
    if (value === code) return kind as MicrosoftOAuthFailureKind;
  }
  return null;
}

/**
 * True for a `<machine code>: <message>` string produced by
 * formatMicrosoftOAuthFailureForMailboxFlow (the code before the first `:` is a
 * known MICROSOFT_OAUTH_FAILURE_ERROR_CODES value).
 */
export function isMappedMicrosoftOAuthMessage(message: string | null | undefined): boolean {
  if (!message) return false;
  const idx = message.indexOf(':');
  if (idx <= 0) return false;
  return kindFromMicrosoftOAuthErrorCode(message.slice(0, idx)) !== null;
}

/** Email / calendar callback copy (the callbacks post this to the opener window). */
export function describeMicrosoftOAuthFailureForMailboxFlow(
  kind: MicrosoftOAuthFailureKind,
  context: { redirectUri?: string | null } = {}
): string {
  switch (kind) {
    case 'single_tenant_app':
      return 'Microsoft rejected the sign-in because this app registration is single-tenant. Enter the directory (tenant) ID on the Microsoft profile, or make the app multi-tenant (Accounts in any organizational directory).';
    case 'app_not_in_directory':
      return "Microsoft could not find this app registration in the directory named by the profile's Tenant ID. Check that the Tenant ID on the Microsoft profile is the directory (tenant) ID where the app was registered.";
    case 'user_wrong_directory':
      return 'The account you signed in with belongs to a different directory than this single-tenant app. Sign in with an account from the app\'s directory, or make the app multi-tenant.';
    case 'invalid_client_secret':
      return 'Microsoft rejected the client secret on the Microsoft profile. Make sure you saved the secret Value, not its Secret ID.';
    case 'expired_client_secret':
      return 'The client secret on the Microsoft profile has expired. Create a new secret in Azure and update the profile.';
    case 'admin_consent_required':
      return 'Microsoft needs a Microsoft 365 administrator to approve this app before anyone can connect. Ask an administrator to grant admin consent for the app\'s delegated permissions, then connect again.';
    case 'redirect_uri_mismatch':
      return context.redirectUri
        ? `Microsoft rejected the redirect URI because it is not registered on the app. Add this exact URI under Authentication > Web redirect URIs: ${context.redirectUri}`
        : 'Microsoft rejected the redirect URI because it is not registered on the app. Add the redirect URI shown on the Microsoft app registration screen under Authentication > Web redirect URIs.';
  }
}

/**
 * The `<machine code>: <message>` string persisted to a provider's error field
 * (email_providers.error_message) for a mapped failure. Shared by the OAuth
 * callbacks' persistence and the background token-refresh paths so a stored
 * error reads the same whichever path produced it.
 */
export function formatMicrosoftOAuthFailureForMailboxFlow(
  kind: MicrosoftOAuthFailureKind,
  context: { redirectUri?: string | null } = {}
): string {
  return `${MICROSOFT_OAUTH_FAILURE_ERROR_CODES[kind]}: ${describeMicrosoftOAuthFailureForMailboxFlow(kind, context)}`;
}

export interface SafeMicrosoftOAuthFailure {
  status?: number;
  error?: string;
  errorCodes?: number[];
  errorDescription?: string;
  traceId?: string;
  correlationId?: string;
  /** Network / non-HTTP failure message when there is no response body. */
  message?: string;
}

/** Legacy extraction for existing consumers. Free-text fields can still contain provider data. */
export function toSafeMicrosoftOAuthFailure(err: unknown): SafeMicrosoftOAuthFailure {
  const e = err as any;
  const data = e?.response?.data;
  const body = data && typeof data === 'object' ? data : {};
  const out: SafeMicrosoftOAuthFailure = {};
  if (typeof e?.response?.status === 'number') out.status = e.response.status;
  if (typeof body.error === 'string') out.error = body.error;
  if (Array.isArray(body.error_codes)) out.errorCodes = body.error_codes.map(Number).filter(Number.isFinite);
  if (typeof body.error_description === 'string') out.errorDescription = body.error_description;
  if (typeof body.trace_id === 'string') out.traceId = body.trace_id;
  if (typeof body.correlation_id === 'string') out.correlationId = body.correlation_id;
  if (!e?.response && typeof e?.message === 'string') {
    // Axios network errors can embed the request URL but not the body.
    out.message = e.message;
  }
  return out;
}

export function classifySafeMicrosoftOAuthFailure(f: SafeMicrosoftOAuthFailure): MicrosoftOAuthFailureKind | null {
  return classifyMicrosoftOAuthFailure({
    error: f.error,
    errorDescription: f.errorDescription,
    errorCodes: f.errorCodes,
  });
}

type MicrosoftOAuthOperation = 'authorize' | 'exchange' | 'refresh';
type NormalizedFailureKind = MicrosoftOAuthFailureKind | 'refresh_grant_invalid' | 'transient';

export interface MicrosoftOAuthSupportReference {
  aadstsCode?: number;
  traceId?: string;
  correlationId?: string;
}

export interface NormalizedMicrosoftOAuthFailure {
  code: string;
  message: string;
  kind?: NormalizedFailureKind;
  status?: number;
  support: MicrosoftOAuthSupportReference;
}

const CALENDAR_REFRESH_CODES = {
  invalidGrant: 'microsoft_refresh_grant_invalid',
  transient: 'microsoft_oauth_temporarily_unavailable',
  fallback: 'microsoft_token_refresh_failed',
};

const REFRESH_GRANT_CODES = new Set([70008, 70043, 700082, 700084, 50173]);
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asAadstsCode(value: unknown): number | undefined {
  if (typeof value === 'string' && /^[1-9][0-9]{2,6}$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 9_999_999
    ? value
    : undefined;
}

function asGuid(value: unknown): string | undefined {
  return typeof value === 'string' && value.length === 36 && GUID.test(value)
    ? value.toLowerCase()
    : undefined;
}

/** Consumes the identity-platform payload at the boundary. Output is entirely allowlisted. */
export function normalizeMicrosoftOAuthFailure(
  operation: MicrosoftOAuthOperation,
  payload: unknown,
  options: { status?: unknown; network?: boolean } = {}
): NormalizedMicrosoftOAuthFailure {
  const body = asRecord(payload);
  const description = typeof body?.error_description === 'string' && body.error_description.length <= 8192
    ? body.error_description : '';
  const structured = Array.isArray(body?.error_codes) ? body.error_codes.slice(0, 32) : [];
  const described = Array.from(description.matchAll(/\bAADSTS([1-9][0-9]{2,6})\b/gi), match => match[1]);
  const codes = [...structured, ...described].map(asAadstsCode);
  const recognized = codes.find(code => code !== undefined && (
    CODE_TO_KIND[code] || (operation === 'refresh' && REFRESH_GRANT_CODES.has(code))
  ));
  const aadstsCode = recognized ?? codes.find(code => code !== undefined);
  const traceId = asGuid(body?.trace_id) ?? asGuid(/\bTrace ID:[ \t]*([^\s,;]+)/i.exec(description)?.[1]);
  const correlationId = asGuid(body?.correlation_id) ?? asGuid(/\bCorrelation ID:[ \t]*([^\s,;]+)/i.exec(description)?.[1]);
  const support: MicrosoftOAuthSupportReference = {
    ...(aadstsCode !== undefined && { aadstsCode }),
    ...(traceId && { traceId }),
    ...(correlationId && { correlationId }),
  };
  const status = typeof options.status === 'number' && Number.isInteger(options.status) &&
    options.status >= 100 && options.status <= 599 ? options.status : undefined;
  const metadata = { support, ...(status !== undefined && { status }) };
  const oauthCode = typeof body?.error === 'string' ? body.error.toLowerCase() : undefined;
  const kind = recognized !== undefined ? CODE_TO_KIND[recognized] : undefined;
  const mappedKind = kind ?? (recognized === undefined && oauthCode === 'consent_required' ? 'admin_consent_required' : undefined);

  if (mappedKind) {
    return {
      ...metadata,
      kind: mappedKind,
      code: MICROSOFT_OAUTH_FAILURE_ERROR_CODES[mappedKind],
      message: mappedKind === 'redirect_uri_mismatch' && operation !== 'refresh'
        ? `Microsoft rejected the redirect URI. In your Microsoft app registration under Authentication > Web redirect URIs, register your Alga PSA base URL followed by ${MICROSOFT_EMAIL_CALLBACK_PATH}.`
        : describeMicrosoftOAuthFailureForMailboxFlow(mappedKind),
    };
  }
  const knownInvalidGrant = recognized !== undefined && REFRESH_GRANT_CODES.has(recognized);
  if (!knownInvalidGrant && (options.network || status === 408 || status === 429 || (status !== undefined && status >= 500) ||
      oauthCode === 'temporarily_unavailable' || oauthCode === 'server_error')) {
    return {
      ...metadata,
      kind: 'transient',
      code: CALENDAR_REFRESH_CODES.transient,
      message: 'Microsoft could not complete the request. Try again in a few minutes.',
    };
  }
  if (operation === 'refresh' && (knownInvalidGrant || oauthCode === 'invalid_grant')) {
    return {
      ...metadata,
      kind: 'refresh_grant_invalid',
      code: CALENDAR_REFRESH_CODES.invalidGrant,
      message: 'Microsoft calendar authorization has expired or been revoked. Reconnect the Microsoft calendar in settings.',
    };
  }
  if (operation === 'refresh') {
    return {
      ...metadata,
      code: CALENDAR_REFRESH_CODES.fallback,
      message: 'Microsoft could not refresh calendar authorization. Check the Microsoft app credentials and reconnect the calendar in settings.',
    };
  }
  const authorizationCode = oauthCode === 'access_denied' ? 'access_denied' : 'microsoft_authorization_failed';
  return {
    ...metadata,
    code: operation === 'exchange' ? 'token_exchange_failed' : authorizationCode,
    message: 'Microsoft authorization failed. Start authorization again from the mailbox form.',
  };
}

export function normalizeMicrosoftTokenRequestFailure(
  operation: 'exchange' | 'refresh',
  error: unknown
): NormalizedMicrosoftOAuthFailure {
  const response = asRecord(asRecord(error)?.response);
  return normalizeMicrosoftOAuthFailure(operation, response?.data, {
    status: response?.status,
    network: !response,
  });
}

export function withMicrosoftOAuthSupportReference(failure: NormalizedMicrosoftOAuthFailure): string {
  const { aadstsCode, traceId, correlationId } = failure.support;
  const reference = [
    aadstsCode && `AADSTS${aadstsCode}`,
    traceId && `Trace ID: ${traceId}`,
    correlationId && `Correlation ID: ${correlationId}`,
  ].filter(Boolean).join(', ');
  return reference ? `${failure.message} (Microsoft reference: ${reference})` : failure.message;
}

export function isMicrosoftCalendarRefreshMessage(message: string): boolean {
  return isMappedMicrosoftOAuthMessage(message) ||
    Object.values(CALENDAR_REFRESH_CODES).some(code => message.startsWith(`${code}: `));
}

export const MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING =
  'Outlook calendar categories are unavailable. Reconnect this Microsoft calendar and grant MailboxSettings.ReadWrite permission to show the owning Alga calendar as a category. Event notes will still show the calendar name.';

export function getMicrosoftCalendarCategoryConsentWarning(message?: string | null): string | undefined {
  if (message?.endsWith(MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING)) {
    return MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING;
  }
}

/** Safe to pass through calendar wrappers and persist or log at their call sites. */
export class MicrosoftCalendarRefreshError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly microsoftOAuthFailureKind?: NormalizedFailureKind;

  constructor(readonly microsoftOAuthFailure: NormalizedMicrosoftOAuthFailure, hasCategoryConsentWarning = false) {
    const message = `${microsoftOAuthFailure.code}: ${withMicrosoftOAuthSupportReference(microsoftOAuthFailure)}`;
    // Provider status has one text field. Keep the independent warning as a
    // fixed suffix so a fresh adapter can restore it on successful recovery.
    super(hasCategoryConsentWarning ? `${message}\n${MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING}` : message);
    this.name = 'MicrosoftCalendarRefreshError';
    this.code = microsoftOAuthFailure.code;
    this.status = microsoftOAuthFailure.status;
    this.microsoftOAuthFailureKind = microsoftOAuthFailure.kind;
  }
}
