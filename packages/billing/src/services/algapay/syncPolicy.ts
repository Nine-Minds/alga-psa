import {
  AlgaPayAuthError,
  AlgaPayConfigurationError,
  AlgaPayConflictError,
  AlgaPayNotFoundError,
  AlgaPayRateLimitError,
  AlgaPayServerError,
  AlgaPayTransportError,
  AlgaPayValidationError,
  sanitizeAlgaPayErrorMessage,
} from '@alga-psa/shared/lib/algapay';
import type { AlgapayConnectionRow, AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import { AlgaPayConnectionError, AlgaPayPublishGateError } from './types';

/**
 * Pure policy, backoff, schema-version encoding, error classification, and
 * dispatch-gate helpers for the AlgaPay outbound sync engine (plan pl-9b55ce36, slice S5).
 */

export type AlgaPayCommandCategory =
  | 'collection'
  | 'automatic_debit'
  | 'renewal'
  | 'read_reconcile'
  | 'mutation';

export interface AlgaPayOutboxRetryPolicy {
  /** Initial retry delay for attempt 1 in milliseconds (default 1,000). */
  baseDelayMs: number;
  /** Maximum exponential backoff delay in milliseconds (default 300,000 = 5m). */
  maxDelayMs: number;
  /** Symmetric jitter ratio in [0, 1] applied around the exponential delay (default 0.25). */
  jitterRatio: number;
  /** Lease duration before an `in_flight` row is reclaimed after a crash (default 60,000 = 60s). */
  leaseDurationMs: number;
  /** Hard upper cap on Retry-After honored from 429 responses (default 600,000 = 10m). */
  maxRetryAfterMs: number;
  /** Default number of commands claimed per dispatch tick (default 25). */
  defaultBatchLimit: number;
  /** Hard upper bound on commands claimed per dispatch tick (default 100). */
  maxBatchLimit: number;
}

export const ALGAPAY_DEFAULT_OUTBOX_POLICY: Readonly<AlgaPayOutboxRetryPolicy> = {
  baseDelayMs: 1_000,
  maxDelayMs: 300_000,
  jitterRatio: 0.25,
  leaseDurationMs: 60_000,
  maxRetryAfterMs: 600_000,
  defaultBatchLimit: 25,
  maxBatchLimit: 100,
};

export const ALGAPAY_EVENT_POLLER_BOUNDS = {
  defaultLimit: 50,
  maxLimit: 200,
  defaultWaitSeconds: 0,
  maxWaitSeconds: 25,
  defaultMaxPages: 10,
  maxMaxPages: 50,
  defaultMaxRepairsPerCycle: 2,
  maxRepairsPerCycle: 5,
} as const;

export const ALGAPAY_SNAPSHOT_BOUNDS = {
  defaultLimit: 50,
  maxLimit: 200,
  defaultMaxPages: 100,
  maxMaxPages: 500,
} as const;

const EXTRA_SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\b\d{13,19}\b/g, // potential PAN / long account numbers
  /\b(?:iban|routing|account|card)[_:\s-]*[A-Za-z0-9]{6,}\b/gi,
];

/**
 * Strips credentials, bearer tokens, emails, and potential payment-account numbers
 * before persisting any sync diagnostic code or detail.
 */
export function sanitizeSyncDetail(raw: string, maxLength = 240): string {
  let cleaned = sanitizeAlgaPayErrorMessage(raw);
  for (const pattern of EXTRA_SENSITIVE_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned.length > maxLength) {
    return cleaned.slice(0, maxLength);
  }
  return cleaned;
}

/**
 * Normalizes an error code into a short, payer-data-free machine token safe for
 * `algapay_command_outbox.last_error_code`.
 */
export function sanitizeSyncErrorCode(raw: string): string {
  const cleaned = sanitizeSyncDetail(raw, 100)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'unknown_error';
}

/**
 * Converts a wire `schema_version` string (e.g. "1.0", "2.0", "1.2") into a
 * PostgreSQL-safe INTEGER (`major * 100 + minor`) for `algapay_event_inbox.schema_version`.
 *
 * Always run `evaluateEventBatch` against the raw string first; preserve the raw
 * string in `payload._schema_version` alongside this integer encoding.
 */
export function encodeAlgaPaySchemaVersion(rawVersion: string): number {
  const trimmed = rawVersion.trim();
  const dotted = /^(\d+)\.(\d+)$/.exec(trimmed);
  if (dotted) {
    const major = Number.parseInt(dotted[1], 10);
    const minor = Number.parseInt(dotted[2], 10);
    const encoded = major * 100 + Math.min(99, minor);
    if (Number.isSafeInteger(encoded) && encoded >= 0 && encoded <= 2_147_483_647) {
      return encoded;
    }
  }
  const whole = /^(\d+)$/.exec(trimmed);
  if (whole) {
    const major = Number.parseInt(whole[1], 10);
    const encoded = major * 100;
    if (Number.isSafeInteger(encoded) && encoded >= 0 && encoded <= 2_147_483_647) {
      return encoded;
    }
  }
  return 0;
}

/** Decodes an encoded integer schema version back to "major.minor" display form. */
export function decodeAlgaPaySchemaVersion(encoded: number): string {
  if (!Number.isInteger(encoded) || encoded <= 0) return 'unknown';
  const major = Math.floor(encoded / 100);
  const minor = encoded % 100;
  return `${major}.${minor}`;
}

/**
 * Computes bounded exponential backoff with jitter, honoring `Retry-After` when present.
 */
export function computeNextAttemptDelayMs(
  attemptCount: number,
  options: {
    retryAfterMs?: number | null;
    policy?: Partial<AlgaPayOutboxRetryPolicy>;
    rng?: () => number;
  } = {},
): number {
  const policy: AlgaPayOutboxRetryPolicy = {
    ...ALGAPAY_DEFAULT_OUTBOX_POLICY,
    ...(options.policy ?? {}),
  };
  const safeAttempt = Math.max(1, Math.floor(attemptCount));
  const rawRng = options.rng ? options.rng() : Math.random();
  const clampedRng = Math.min(1, Math.max(0, Number.isFinite(rawRng) ? rawRng : 0.5));

  const expDelay = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * Math.pow(2, Math.min(20, safeAttempt - 1)),
  );
  const jitterRatio = Math.min(1, Math.max(0, policy.jitterRatio));
  const jitterFactor = 1 + (clampedRng * 2 - 1) * jitterRatio;
  const jitteredDelay = Math.min(policy.maxDelayMs, Math.max(0, Math.round(expDelay * jitterFactor)));

  if (options.retryAfterMs !== undefined && options.retryAfterMs !== null && Number.isFinite(options.retryAfterMs)) {
    const boundedRetryAfter = Math.min(policy.maxRetryAfterMs, Math.max(0, Math.round(options.retryAfterMs)));
    return Math.max(jitteredDelay, boundedRetryAfter);
  }

  return jitteredDelay;
}

export type OutboxCommandErrorClassification =
  | { kind: 'fenced'; code: string; stopConnection: true }
  | { kind: 'offline'; code: string; stopConnection: true; markRepairRequired: boolean }
  | { kind: 'conflict'; code: string; error: AlgaPayConflictError }
  | { kind: 'transient'; code: string; retryAfterMs: number | null }
  | { kind: 'park'; code: string };

const FENCED_GATE_CODES = new Set([
  'stale_writer_generation',
  'connection_revoked',
  'remote_revoke_pending',
  'transfer_reconciliation_pending',
  'identity_mismatch',
]);

const OFFLINE_GATE_CODES = new Set([
  'connection_unusable',
  'not_connected',
  'credentials_rejected',
  'no_credentials',
]);

const PARK_GATE_CODES = new Set([
  'immutable_routing',
  'missing_grant',
  'capability_disabled',
  'not_found',
  'mapping_not_active',
  'no_default_merchant',
  'invalid_state',
]);

/**
 * Classifies an error thrown while executing an outbox command according to CONTRACT.md:
 * - Fenced / revoked / transferring -> stop dispatching mutations for this connection.
 * - Offline / credentials rejected -> defer & stop connection until connectivity/auth recovers.
 * - 409 Conflict -> invoke handler conflict resolution against canonical remote state (never blind retry).
 * - Timeout / transport / 429 / 5xx -> retry same intent with bounded backoff + Retry-After.
 * - 400 / 422 / 404 / configuration / permanent gate violations -> park (`status = 'failed'`).
 */
export function classifyOutboxCommandError(error: unknown): OutboxCommandErrorClassification {
  if (error instanceof AlgaPayPublishGateError) {
    if (FENCED_GATE_CODES.has(error.code)) {
      return { kind: 'fenced', code: sanitizeSyncErrorCode(error.code), stopConnection: true };
    }
    if (OFFLINE_GATE_CODES.has(error.code)) {
      return {
        kind: 'offline',
        code: sanitizeSyncErrorCode(error.code),
        stopConnection: true,
        markRepairRequired: error.code === 'credentials_rejected',
      };
    }
    if (PARK_GATE_CODES.has(error.code)) {
      return { kind: 'park', code: sanitizeSyncErrorCode(error.code) };
    }
    return { kind: 'park', code: sanitizeSyncErrorCode(error.code) };
  }

  if (error instanceof AlgaPayConnectionError) {
    if (FENCED_GATE_CODES.has(error.code)) {
      return { kind: 'fenced', code: sanitizeSyncErrorCode(error.code), stopConnection: true };
    }
    if (OFFLINE_GATE_CODES.has(error.code)) {
      return {
        kind: 'offline',
        code: sanitizeSyncErrorCode(error.code),
        stopConnection: true,
        markRepairRequired: error.code === 'credentials_rejected',
      };
    }
    return { kind: 'park', code: sanitizeSyncErrorCode(error.code) };
  }

  if (error instanceof AlgaPayAuthError) {
    if (error.code === 'stale_writer_generation' || error.code === 'connection_revoked') {
      return { kind: 'fenced', code: sanitizeSyncErrorCode(error.code), stopConnection: true };
    }
    if (error.code === 'missing_grant' || error.code === 'capability_disabled') {
      return { kind: 'park', code: sanitizeSyncErrorCode(error.code) };
    }
    return {
      kind: 'offline',
      code: sanitizeSyncErrorCode(error.code),
      stopConnection: true,
      markRepairRequired: false,
    };
  }

  if (error instanceof AlgaPayConflictError) {
    return { kind: 'conflict', code: sanitizeSyncErrorCode(error.code), error };
  }

  if (error instanceof AlgaPayRateLimitError) {
    return {
      kind: 'transient',
      code: sanitizeSyncErrorCode(error.code),
      retryAfterMs: error.retryAfterMs,
    };
  }

  if (error instanceof AlgaPayServerError) {
    return {
      kind: 'transient',
      code: sanitizeSyncErrorCode(error.code),
      retryAfterMs: null,
    };
  }

  if (error instanceof AlgaPayTransportError) {
    return {
      kind: 'transient',
      code: error.timedOut ? 'transport_timeout' : 'transport_error',
      retryAfterMs: null,
    };
  }

  if (
    error instanceof AlgaPayValidationError ||
    error instanceof AlgaPayNotFoundError ||
    error instanceof AlgaPayConfigurationError
  ) {
    return { kind: 'park', code: sanitizeSyncErrorCode(error.code) };
  }

  return {
    kind: 'transient',
    code: 'unexpected_error',
    retryAfterMs: null,
  };
}

export interface CommandDispatchGateInput {
  connection: Pick<AlgapayConnectionRow, 'status' | 'revoked_at' | 'last_sync_at' | 'capabilities'>;
  delegation: Pick<AlgapayInvoiceDelegationRow, 'authority_expires_at' | 'state'> | null;
  category: AlgaPayCommandCategory;
  requiresUsableAuthority?: boolean;
  requiresSyncedState?: boolean;
  now: Date;
}

export type CommandDispatchGateDecision =
  | { allowed: true }
  | {
      allowed: false;
      /**
       * - `defer`: keep command `pending` (with `last_error_code`) so it can run once the gate clears.
       * - `block`: park command `failed` (with `last_error_code`) because the authority/precondition is expired.
       */
      action: 'defer' | 'block';
      code: string;
      stopConnection: boolean;
    };

/**
 * Pure local pre-dispatch policy gate for outbound commands (CONTRACT §2–3, T005).
 *
 * Enforces:
 * - Fenced / revoked / disconnected / remote_revoke_pending / transferring connections stop mutations.
 * - While offline or repair-pending: automatic debit commands are deferred even before authority
 *   expiry, and renewal commands are deferred until events/snapshot have reconciled.
 * - On `restricted` / `pending_requirements` connections: non-`read_reconcile` commands are deferred
 *   without stopping the connection so `read_reconcile` commands can still run.
 * - When a delegation's `authority_expires_at <= now`: new collection / automatic-debit commands are
 *   blocked, while `read_reconcile` and post-sync `renewal` commands remain permitted.
 */
export function evaluateCommandDispatchGate(
  input: CommandDispatchGateInput,
): CommandDispatchGateDecision {
  const { connection, delegation, category, now } = input;
  const caps = connection.capabilities ?? {};

  if (caps.remote_revoke_pending) {
    return {
      allowed: false,
      action: 'defer',
      code: 'remote_revoke_pending',
      stopConnection: true,
    };
  }
  if (connection.revoked_at || connection.status === 'disconnected') {
    return {
      allowed: false,
      action: 'defer',
      code: 'connection_revoked',
      stopConnection: true,
    };
  }
  if (caps.writer_fenced) {
    return {
      allowed: false,
      action: 'defer',
      code: 'stale_writer_generation',
      stopConnection: true,
    };
  }
  if (caps.transfer) {
    return {
      allowed: false,
      action: 'defer',
      code: 'transfer_reconciliation_pending',
      stopConnection: true,
    };
  }

  const isOffline = connection.status === 'offline' || connection.status === 'pending_authorization';
  const isUnsynced = Boolean(caps.sync?.repair_required) || connection.last_sync_at === null;

  if (category === 'automatic_debit') {
    if (isOffline) {
      return {
        allowed: false,
        action: 'defer',
        code: 'automatic_debit_deferred_offline',
        stopConnection: false,
      };
    }
    if (isUnsynced) {
      return {
        allowed: false,
        action: 'defer',
        code: 'automatic_debit_deferred_unsynced',
        stopConnection: false,
      };
    }
  }

  if (category === 'renewal' || input.requiresSyncedState === true) {
    if (isOffline) {
      return {
        allowed: false,
        action: 'defer',
        code: 'renewal_blocked_offline',
        stopConnection: false,
      };
    }
    if (isUnsynced) {
      return {
        allowed: false,
        action: 'defer',
        code: 'renewal_blocked_until_synced',
        stopConnection: false,
      };
    }
  }

  if (isOffline) {
    return {
      allowed: false,
      action: 'defer',
      code: 'connection_offline',
      stopConnection: true,
    };
  }

  if (connection.status !== 'ready' && category !== 'read_reconcile') {
    return {
      allowed: false,
      action: 'defer',
      code: 'connection_unusable',
      stopConnection: false,
    };
  }

  const authorityExpired =
    delegation?.authority_expires_at !== null &&
    delegation?.authority_expires_at !== undefined &&
    new Date(delegation.authority_expires_at).getTime() <= now.getTime();

  const needsUsableAuthority =
    input.requiresUsableAuthority ?? (category === 'collection' || category === 'automatic_debit');

  if (authorityExpired && needsUsableAuthority && category !== 'read_reconcile') {
    return {
      allowed: false,
      action: 'block',
      code: 'authority_expired',
      stopConnection: false,
    };
  }

  return { allowed: true };
}
