import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import {
  getActionErrorMessageKey,
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { AlgaPayConnectionActionError } from '../../../actions/algapayConnectionActions';

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const LOCAL_HTTP_SUFFIXES = ['.local', '.localhost', '.test', '.internal'];

/**
 * Validates that a remote AlgaPay URL is safe to render as an external link.
 * Allows `https:` for any host and `http:` strictly for local/sandbox loopback hosts.
 */
export function isSafeExternalUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return LOCAL_HTTP_HOSTS.has(host) || LOCAL_HTTP_SUFFIXES.some((suffix) => host.endsWith(suffix));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Formats integer basis points (0..10000, where 290 = 2.90%) using locale-aware percentage formatting.
 */
export function formatBasisPointsPercent(basisPoints: number, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: 'percent',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(basisPoints / 10_000);
  } catch {
    return `${(basisPoints / 100).toFixed(2)}%`;
  }
}

/**
 * Formats integer minor units in the advertised currency using the shared core currency formatter.
 */
export function formatMinorAmount(minorUnits: number, currency: string, locale?: string): string {
  return formatCurrencyFromMinorUnits(minorUnits, locale, currency);
}

/**
 * Resolves the standard minor-unit exponent for an ISO-4217 currency code using Intl
 * (e.g. 0 for JPY, 2 for USD/EUR/GBP, 3 for KWD) without hardcoding currencies.
 */
export function getCurrencyMinorUnitDigits(currency: string): number {
  try {
    const digits = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency.toUpperCase(),
    }).resolvedOptions().maximumFractionDigits;
    return typeof digits === 'number' && Number.isFinite(digits) ? digits : 2;
  } catch {
    return 2;
  }
}

/**
 * Formats integer minor units as a plain numeric major-unit string for editable inputs.
 */
export function formatMinorToMajorInput(minorUnits: number, currency: string): string {
  const digits = getCurrencyMinorUnitDigits(currency);
  if (digits === 0) return String(Math.round(minorUnits));
  const factor = 10 ** digits;
  return (minorUnits / factor).toFixed(digits);
}

/**
 * Parses a plain numeric major-unit input string into a positive integer minor-unit amount,
 * returning null if invalid or non-positive.
 */
export function parseMajorUnitsToMinor(raw: string, currency: string): number | null {
  const normalized = raw.trim().replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return null;
  const digits = getCurrencyMinorUnitDigits(currency);
  const [wholePart, fracPart = ''] = normalized.split('.');
  if (fracPart.length > digits) return null;
  const paddedFrac = fracPart.padEnd(digits, '0');
  const combined = digits === 0 ? wholePart : `${wholePart}${paddedFrac}`;
  const minor = Number.parseInt(combined, 10);
  if (!Number.isSafeInteger(minor) || minor <= 0) return null;
  return minor;
}

/**
 * Formats an elapsed duration in milliseconds into a concise human-readable age.
 */
export function formatDurationAge(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const clamped = Math.max(0, ms);
  const seconds = Math.floor(clamped / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  if (hours < 24) return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Formats an ISO-8601 timestamp into a localized medium date + short time string.
 */
export function formatAlgaPayTimestamp(iso: string | null | undefined, locale?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

const KNOWN_REVOKE_DETAIL_CODES = new Set([
  'remote_not_found',
  'remote_refused_connection_revoked',
  'credentials_missing',
  'refresh_failed',
  'refresh_unavailable',
  'transport_failure',
  'remote_unavailable',
  'malformed_response',
  'environment_mismatch',
  'connection_id_mismatch',
  'identity_mismatch',
  'not_revoked',
  'invalid_revoked_at',
  'remote_conflict',
  'remote_rejected',
  'unexpected_error',
]);

/**
 * Maps `remoteRevokeDetail` to a fixed allowlisted i18n key suffix so raw provider text never leaks.
 */
export function getRemoteRevokeDetailKey(detail: string | null | undefined): string {
  if (detail && KNOWN_REVOKE_DETAIL_CODES.has(detail)) {
    return detail;
  }
  return 'unknown';
}

const KNOWN_DEGRADED_REASON_CODES = new Set([
  'stale_writer_generation',
  'credentials_rejected',
  'connection_revoked',
  'verification_required',
  'account_restricted',
  'compliance_hold',
  'service_unavailable',
  'network_error',
]);

/**
 * Returns the i18n key suffix for known machine-coded degraded reasons, or null if custom.
 */
export function getKnownDegradedReasonKey(reason: string | null | undefined): string | null {
  if (reason && KNOWN_DEGRADED_REASON_CODES.has(reason)) {
    return reason;
  }
  return null;
}

const KNOWN_REQUIREMENT_CODES = new Set([
  'bank_account',
  'business_verification',
  'tax_id',
  'beneficial_owners',
  'identity_document',
  'terms_acceptance',
]);

/**
 * Returns the i18n key suffix for known verification requirement codes, or null if custom.
 */
export function getKnownRequirementKey(requirement: string): string | null {
  return KNOWN_REQUIREMENT_CODES.has(requirement) ? requirement : null;
}

export function isAlgaPayActionFailure(value: unknown): value is AlgaPayConnectionActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

/**
 * Extracts a safe localized error string from a server action failure.
 * Never returns raw error messages from arbitrary thrown exceptions.
 */
export function resolveAlgaPayActionError(
  error: unknown,
  translate: (key: string, options?: { defaultValue?: string }) => string,
  fallbackMessage: string,
): string {
  if (isActionMessageError(error) || isActionPermissionError(error)) {
    const messageKey = getActionErrorMessageKey(error);
    const defaultValue = getErrorMessage(error) || fallbackMessage;
    if (messageKey) {
      return translate(messageKey, { defaultValue });
    }
    return defaultValue;
  }
  return fallbackMessage;
}
