/**
 * Tenant-authorized marketplace reader runner with bounded pagination,
 * page staging, compare-and-set (CAS) checkpoints, deduplicated observation
 * commits, explicit failure classification, and crash/process-loss recovery
 * (plan pl-1c2265e9, slice S2, features F005, F006).
 *
 * Dark posture: runs only for an explicitly configured active connection/source.
 * All DB queries flow through `tenantDb(conn, tenant)` and `withTransaction`.
 */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { withTransaction } from '@alga-psa/db';
import {
  MARKETPLACE_COMPLETENESS_VALUES,
  MARKETPLACE_EFFECTIVE_DATE_BASES,
  MARKETPLACE_FEED_MODES,
  MARKETPLACE_VALUE_STATUSES,
  MarketplaceReaderError,
  type MarketplaceConnectionRef,
  type MarketplaceContractVersion,
  type MarketplaceMeasureDescriptor,
  type MarketplaceNormalizedRecord,
  type MarketplaceProviderRegistration,
  type MarketplaceProviderRegistry,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
  type MarketplaceRowRejection,
  type MarketplaceStreamDescriptor,
} from './contracts';
import {
  abortUncommittedMarketplaceStagedPages,
  ensureMarketplaceStreamCheckpoint,
  getMarketplaceConnection,
  getMarketplaceSource,
  getMarketplaceStreamCheckpoint,
  insertMarketplaceIngestionRun,
  insertMarketplaceObservationDeduplicated,
  insertMarketplaceRowRejections,
  insertMarketplaceStagedPage,
  markAbandonedMarketplaceRunsInterrupted,
  markMarketplaceStagedPageAborted,
  markMarketplaceStagedPageCommitted,
  marketplaceTables,
  releaseMarketplaceStreamLease,
  resolveMarketplaceConnectionSecret,
  tryCommitMarketplaceCheckpointCas,
  updateMarketplaceIngestionRun,
  upsertMarketplaceExternalIdentity,
  type MarketplaceConnectionRow,
  type MarketplaceIngestionRunStatus,
  type MarketplaceObservationRow,
  type MarketplaceSourceRow,
} from './evidenceRepository';
import {
  classifyObservationTemporalIngestion,
  commitMarketplacePageCoverageAndRemovals,
  recordMarketplaceScopeRunStatus,
  type MarketplaceObservedPageEntry,
} from './coverageTemporal';
import {
  normalizeExactDecimal,
  scrubMarketplaceRecord,
  scrubMarketplaceSecrets,
} from './fingerprint';
import { defaultMarketplaceProviderRegistry } from './registry';

export const DEFAULT_MARKETPLACE_PAGE_SIZE = 100;
export const MAX_MARKETPLACE_PAGE_SIZE = 500;
export const DEFAULT_MARKETPLACE_MAX_PAGES = 50;
export const MAX_MARKETPLACE_MAX_PAGES = 500;
export const DEFAULT_MARKETPLACE_MAX_RETRIES = 3;
export const DEFAULT_MARKETPLACE_RETRY_BASE_DELAY_MS = 250;
export const MAX_MARKETPLACE_RETRY_DELAY_MS = 30_000;
export const DEFAULT_MARKETPLACE_LEASE_TTL_MS = 60_000;

const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/;
const VALID_FEED_MODES = new Set<string>(MARKETPLACE_FEED_MODES);
const VALID_COMPLETENESS = new Set<string>(MARKETPLACE_COMPLETENESS_VALUES);
const VALID_VALUE_STATUSES = new Set<string>(MARKETPLACE_VALUE_STATUSES);
const VALID_EFFECTIVE_BASES = new Set<string>(MARKETPLACE_EFFECTIVE_DATE_BASES);

export type MarketplaceRunnerConfigurationErrorCode =
  | 'invalid_input'
  | 'invalid_pagination'
  | 'connection_not_found'
  | 'connection_inactive'
  | 'source_not_found'
  | 'source_inactive'
  | 'provider_not_registered'
  | 'contract_version_mismatch'
  | 'stream_not_declared'
  | 'reader_not_registered'
  | 'unsupported_feed_mode';

export class MarketplaceRunnerConfigurationError extends Error {
  public readonly code: MarketplaceRunnerConfigurationErrorCode;

  constructor(code: MarketplaceRunnerConfigurationErrorCode, message: string) {
    super(message);
    this.name = 'MarketplaceRunnerConfigurationError';
    this.code = code;
  }
}

/**
 * Thrown inside test lifecycle hooks to simulate hard process loss (SIGKILL).
 * Bypasses failure finalization and lease release so the run stays `running`
 * and its staged page stays `staged` for crash-recovery testing.
 */
export class MarketplaceSimulatedProcessLossError extends Error {
  constructor(message = 'Simulated worker process loss') {
    super(message);
    this.name = 'MarketplaceSimulatedProcessLossError';
  }
}

class MarketplaceCheckpointConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketplaceCheckpointConflictError';
  }
}

class MarketplaceResponseValidationError extends Error {
  public readonly failureCode: string;

  constructor(failureCode: string, message: string) {
    super(message);
    this.name = 'MarketplaceResponseValidationError';
    this.failureCode = failureCode;
  }
}

export interface MarketplacePageCommitContext {
  readonly tenant: string;
  readonly connection: MarketplaceConnectionRow;
  readonly source: MarketplaceSourceRow;
  readonly runId: string;
  readonly stagedPageId: string;
  readonly pageSequence: number;
  readonly response: MarketplaceReaderResponse;
  readonly validRecords: readonly MarketplaceNormalizedRecord[];
  readonly committedObservations: readonly MarketplaceObservationRow[];
  readonly inferredRemovals?: readonly MarketplaceObservationRow[];
  readonly now: Date;
}

export interface MarketplaceRunnerLifecycleHooks {
  readonly afterPageStaged?: (ctx: {
    runId: string;
    pageSequence: number;
    stagedPageId: string;
    requestedCheckpoint: string | null;
    expectedCheckpointVersion: string;
    nextCheckpoint: string | null;
  }) => Promise<void> | void;
  readonly beforePageCommit?: (ctx: {
    runId: string;
    pageSequence: number;
    stagedPageId: string;
    requestedCheckpoint: string | null;
    expectedCheckpointVersion: string;
    nextCheckpoint: string | null;
  }) => Promise<void> | void;
  readonly afterPageCommitted?: (ctx: {
    runId: string;
    pageSequence: number;
    stagedPageId: string;
    committedCheckpoint: string | null;
    committedCheckpointVersion: string;
    acceptedCount: number;
    deduplicatedCount: number;
    rejectedCount: number;
  }) => Promise<void> | void;
  /**
   * Extension point executed inside the same atomic page-commit transaction
   * after CAS checkpoint advance and observation inserts. Reserved for S3
   * completeness-driven removal (F007) and late/out-of-order tracking (F008).
   */
  readonly onPageCommitExtension?: (
    trx: Knex.Transaction,
    ctx: MarketplacePageCommitContext
  ) => Promise<void>;
}

export type MarketplaceSecretResolver = (
  tenant: string,
  credentialSecretRefs: Readonly<Record<string, string>>,
  credentialKey: string
) => Promise<string>;

export interface RunMarketplaceReaderInput {
  readonly conn: Knex;
  readonly tenant: string;
  readonly connectionId: string;
  readonly sourceId: string;
  readonly registry?: MarketplaceProviderRegistry;
  readonly jobId?: string | null;
  readonly workerId?: string;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly leaseTtlMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly resolveSecret?: MarketplaceSecretResolver;
  readonly hooks?: MarketplaceRunnerLifecycleHooks;
}

export interface MarketplaceReaderRunResult {
  readonly runId: string;
  readonly tenant: string;
  readonly connectionId: string;
  readonly sourceId: string;
  readonly status: MarketplaceIngestionRunStatus;
  readonly startingCheckpoint: string | null;
  readonly startingCheckpointVersion: string;
  readonly committedCheckpoint: string | null;
  readonly committedCheckpointVersion: string | null;
  readonly pagesProcessed: number;
  readonly recordsAccepted: number;
  readonly recordsDeduplicated: number;
  readonly recordsRejected: number;
  readonly inferredRemovals: number;
  readonly attemptCount: number;
  readonly truncatedByMaxPages: boolean;
  readonly supersededRunIds: readonly string[];
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
}

export function validateBoundedPagination(input: {
  pageSize?: number;
  maxPages?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  leaseTtlMs?: number;
}): {
  pageSize: number;
  maxPages: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  leaseTtlMs: number;
} {
  const pageSize = input.pageSize ?? DEFAULT_MARKETPLACE_PAGE_SIZE;
  const maxPages = input.maxPages ?? DEFAULT_MARKETPLACE_MAX_PAGES;
  const maxRetries = input.maxRetries ?? DEFAULT_MARKETPLACE_MAX_RETRIES;
  const retryBaseDelayMs =
    input.retryBaseDelayMs ?? DEFAULT_MARKETPLACE_RETRY_BASE_DELAY_MS;
  const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_MARKETPLACE_LEASE_TTL_MS;

  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_MARKETPLACE_PAGE_SIZE) {
    throw new MarketplaceRunnerConfigurationError(
      'invalid_pagination',
      `pageSize must be an integer between 1 and ${MAX_MARKETPLACE_PAGE_SIZE}; received ${String(pageSize)}.`
    );
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_MARKETPLACE_MAX_PAGES) {
    throw new MarketplaceRunnerConfigurationError(
      'invalid_pagination',
      `maxPages must be an integer between 1 and ${MAX_MARKETPLACE_MAX_PAGES}; received ${String(maxPages)}.`
    );
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 20) {
    throw new MarketplaceRunnerConfigurationError(
      'invalid_pagination',
      `maxRetries must be an integer between 0 and 20; received ${String(maxRetries)}.`
    );
  }
  if (!Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0) {
    throw new MarketplaceRunnerConfigurationError(
      'invalid_pagination',
      `retryBaseDelayMs must be a non-negative number; received ${String(retryBaseDelayMs)}.`
    );
  }
  if (!Number.isInteger(leaseTtlMs) || leaseTtlMs < 100) {
    throw new MarketplaceRunnerConfigurationError(
      'invalid_pagination',
      `leaseTtlMs must be an integer >= 100ms; received ${String(leaseTtlMs)}.`
    );
  }

  return { pageSize, maxPages, maxRetries, retryBaseDelayMs, leaseTtlMs };
}

/**
 * Validate `connectionSecretRefs` against the provider's declared
 * `credentialRequirements`:
 *   - rejects undeclared credential keys (prevents out-of-scope secret access),
 *   - rejects missing/blank required credential references,
 *   - returns a frozen bounded map containing ONLY declared keys.
 */
export function buildBoundedCredentialSecretRefs(
  provider: Pick<MarketplaceProviderRegistration, 'providerKey' | 'credentialRequirements'>,
  rawSecretRefs: Readonly<Record<string, unknown>> | null | undefined
): Readonly<Record<string, string>> {
  const configured =
    rawSecretRefs && typeof rawSecretRefs === 'object' ? rawSecretRefs : {};
  const declaredByKey = new Map(
    provider.credentialRequirements.map((req) => [req.key, req] as const)
  );

  for (const key of Object.keys(configured)) {
    if (!declaredByKey.has(key)) {
      throw new MarketplaceReaderError({
        code: 'invalid_credentials',
        message: `Connection supplies undeclared credential key "${key}" not declared by provider "${provider.providerKey}".`,
        credentialKey: key,
      });
    }
  }

  const bounded: Record<string, string> = {};
  for (const req of provider.credentialRequirements) {
    const rawValue = configured[req.key];
    const hasValue = typeof rawValue === 'string' && rawValue.trim().length > 0;
    if (req.required && !hasValue) {
      throw new MarketplaceReaderError({
        code: 'invalid_credentials',
        message: `Connection is missing required credential secret reference "${req.key}" for provider "${provider.providerKey}".`,
        credentialKey: req.key,
      });
    }
    if (rawValue !== undefined && rawValue !== null && !hasValue) {
      throw new MarketplaceReaderError({
        code: 'invalid_credentials',
        message: `Credential secret reference "${req.key}" for provider "${provider.providerKey}" must be a non-empty string.`,
        credentialKey: req.key,
      });
    }
    if (hasValue) {
      bounded[req.key] = (rawValue as string).trim();
    }
  }

  return Object.freeze(bounded);
}

function isValidIsoTimestamp(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function makeRowRejection(
  record: Partial<MarketplaceNormalizedRecord>,
  reason: string,
  field?: string | null,
  details?: Readonly<Record<string, unknown>>
): MarketplaceRowRejection {
  return {
    code: 'row_rejection',
    sourceEvidenceRef:
      typeof record.sourceEvidenceRef === 'string' && record.sourceEvidenceRef.trim().length > 0
        ? record.sourceEvidenceRef.trim()
        : 'unknown_evidence_ref',
    externalId:
      typeof record.subject?.externalId === 'string' && record.subject.externalId.trim().length > 0
        ? record.subject.externalId.trim()
        : null,
    entityFamily: record.entityFamily ?? null,
    reason,
    field: field ?? null,
    ...(details ? { details } : {}),
  };
}

function validateRecordPayload(
  record: MarketplaceNormalizedRecord,
  context: {
    source: Pick<MarketplaceSourceRow, 'account_scope' | 'provider_namespace' | 'stream_key'>;
    stream: MarketplaceStreamDescriptor;
    measuresByKey: ReadonlyMap<string, MarketplaceMeasureDescriptor>;
    streamMeasures: ReadonlySet<string>;
    streamFamilies: ReadonlySet<string>;
  }
): { valid: true; normalized: MarketplaceNormalizedRecord } | { valid: false; rejection: MarketplaceRowRejection } {
  if (!record || typeof record !== 'object') {
    return {
      valid: false,
      rejection: makeRowRejection({}, 'Record must be a non-null object.'),
    };
  }

  // Undeclared measures are contract violations (not silent row skips).
  const measureDescriptor = context.measuresByKey.get(record.measure);
  if (!measureDescriptor || !context.streamMeasures.has(record.measure)) {
    throw new MarketplaceReaderError({
      code: 'unsupported_measure',
      message: `Measure "${String(record.measure)}" is not declared for stream "${context.stream.streamKey}".`,
      measure: String(record.measure ?? ''),
      streamKey: context.stream.streamKey,
    });
  }

  if (typeof record.sourceEvidenceRef !== 'string' || record.sourceEvidenceRef.trim().length === 0) {
    return {
      valid: false,
      rejection: makeRowRejection(record, 'sourceEvidenceRef must be a non-empty string.', 'sourceEvidenceRef'),
    };
  }

  if (typeof record.contentFingerprint !== 'string' || record.contentFingerprint.trim().length === 0) {
    return {
      valid: false,
      rejection: makeRowRejection(record, 'contentFingerprint must be a non-empty string.', 'contentFingerprint'),
    };
  }

  if (!record.subject || typeof record.subject !== 'object') {
    return {
      valid: false,
      rejection: makeRowRejection(record, 'subject identity must be provided.', 'subject'),
    };
  }

  if (
    !context.streamFamilies.has(record.entityFamily) ||
    !measureDescriptor.entityFamilies.includes(record.entityFamily)
  ) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `entityFamily "${String(record.entityFamily)}" is not supported for measure "${record.measure}" on stream "${context.stream.streamKey}".`,
        'entityFamily'
      ),
    };
  }

  if (record.subject.entityFamily !== record.entityFamily) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `subject.entityFamily "${String(record.subject.entityFamily)}" does not match record.entityFamily "${record.entityFamily}".`,
        'subject.entityFamily'
      ),
    };
  }

  if (
    record.subject.accountScope !== context.source.account_scope ||
    record.subject.providerNamespace !== context.source.provider_namespace
  ) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `subject scope (${record.subject.accountScope}/${record.subject.providerNamespace}) does not match source scope (${context.source.account_scope}/${context.source.provider_namespace}).`,
        'subject'
      ),
    };
  }

  if (typeof record.subject.externalId !== 'string' || record.subject.externalId.trim().length === 0) {
    return {
      valid: false,
      rejection: makeRowRejection(record, 'subject.externalId must be a non-empty string.', 'subject.externalId'),
    };
  }

  if (!measureDescriptor.supportedUnits.includes(record.unit)) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `Unit "${String(record.unit)}" is not declared for measure "${record.measure}".`,
        'unit'
      ),
    };
  }

  if (typeof record.valueStatus !== 'string' || !VALID_VALUE_STATUSES.has(record.valueStatus)) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `Invalid valueStatus "${String(record.valueStatus)}".`,
        'valueStatus'
      ),
    };
  }

  // Currency validation per measure descriptor.
  // Non-value statuses (`missing`, `unsupported`, `stale`, `removed`) may omit
  // currencyCode even on monetary measures, unless `stale` carries a monetary amount.
  const currency = record.currencyCode ?? null;
  const hasMonetaryValue =
    (record.unitAmount !== undefined && record.unitAmount !== null) ||
    (record.totalAmount !== undefined && record.totalAmount !== null);
  const requiresCurrency =
    measureDescriptor.currencyRequirement === 'required' &&
    (record.valueStatus === 'present' ||
      record.valueStatus === 'explicit_zero' ||
      (record.valueStatus === 'stale' && hasMonetaryValue));

  if (requiresCurrency) {
    if (typeof currency !== 'string' || !ISO_CURRENCY_PATTERN.test(currency)) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          `Measure "${record.measure}" requires an uppercase 3-letter ISO-4217 currencyCode.`,
          'currencyCode'
        ),
      };
    }
  } else if (measureDescriptor.currencyRequirement === 'none') {
    if (currency !== null) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          `Measure "${record.measure}" must not specify a currencyCode.`,
          'currencyCode'
        ),
      };
    }
  } else if (currency !== null && (typeof currency !== 'string' || !ISO_CURRENCY_PATTERN.test(currency))) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `Invalid currencyCode "${String(currency)}".`,
        'currencyCode'
      ),
    };
  }

  // Numeric precision & type checks.
  let normalizedQuantity: string | null = null;
  let normalizedUnitAmount: string | null = null;
  let normalizedTotalAmount: string | null = null;
  try {
    normalizedQuantity = normalizeExactDecimal(record.quantityValue, {
      allowNegative: false,
      requireInteger: measureDescriptor.valueType === 'integer_seat',
    });
  } catch (err) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        err instanceof Error ? err.message : 'Invalid quantityValue.',
        'quantityValue'
      ),
    };
  }

  try {
    normalizedUnitAmount = normalizeExactDecimal(record.unitAmount, { allowNegative: true });
  } catch (err) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        err instanceof Error ? err.message : 'Invalid unitAmount.',
        'unitAmount'
      ),
    };
  }

  try {
    normalizedTotalAmount = normalizeExactDecimal(record.totalAmount, { allowNegative: true });
  } catch (err) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        err instanceof Error ? err.message : 'Invalid totalAmount.',
        'totalAmount'
      ),
    };
  }

  if (record.valueStatus === 'explicit_zero') {
    const qtyZero = normalizedQuantity === null || normalizedQuantity === '0.000000';
    const unitZero = normalizedUnitAmount === null || normalizedUnitAmount === '0.000000';
    const totalZero = normalizedTotalAmount === null || normalizedTotalAmount === '0.000000';
    if (!qtyZero || !unitZero || !totalZero) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          'Records with valueStatus "explicit_zero" must carry zero numeric values.',
          'valueStatus'
        ),
      };
    }
    // Preserve explicit_zero as an authoritative zero (`0.000000`), never coerced to null/missing.
    if (
      (measureDescriptor.valueType === 'integer_seat' ||
        measureDescriptor.valueType === 'fractional_usage') &&
      normalizedQuantity === null
    ) {
      normalizedQuantity = '0.000000';
    }
    if (
      measureDescriptor.valueType === 'monetary_amount' &&
      normalizedUnitAmount === null &&
      normalizedTotalAmount === null
    ) {
      normalizedUnitAmount = '0.000000';
    }
  }

  if (record.valueStatus === 'present') {
    if (
      (measureDescriptor.valueType === 'integer_seat' ||
        measureDescriptor.valueType === 'fractional_usage') &&
      normalizedQuantity === null
    ) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          `Present "${measureDescriptor.valueType}" record requires quantityValue.`,
          'quantityValue'
        ),
      };
    }
    if (
      measureDescriptor.valueType === 'monetary_amount' &&
      normalizedUnitAmount === null &&
      normalizedTotalAmount === null
    ) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          'Present monetary_amount record requires unitAmount or totalAmount.',
          'unitAmount'
        ),
      };
    }
  }

  // Dual-time validation.
  if (!isValidIsoTimestamp(record.observedAt)) {
    return {
      valid: false,
      rejection: makeRowRejection(record, 'observedAt must be a valid ISO-8601 timestamp.', 'observedAt'),
    };
  }
  if (!record.effective || typeof record.effective !== 'object') {
    return {
      valid: false,
      rejection: makeRowRejection(record, 'effective time descriptor is required.', 'effective'),
    };
  }
  if (
    typeof record.effective.effectiveDateBasis !== 'string' ||
    !VALID_EFFECTIVE_BASES.has(record.effective.effectiveDateBasis)
  ) {
    return {
      valid: false,
      rejection: makeRowRejection(
        record,
        `Invalid effectiveDateBasis "${String(record.effective.effectiveDateBasis)}".`,
        'effective.effectiveDateBasis'
      ),
    };
  }
  for (const [field, value] of [
    ['effective.effectiveAt', record.effective.effectiveAt],
    ['effective.effectiveStart', record.effective.effectiveStart],
    ['effective.effectiveEnd', record.effective.effectiveEnd],
    ['term.renewalAt', record.term?.renewalAt],
    ['term.cancellationDeadlineAt', record.term?.cancellationDeadlineAt],
  ] as const) {
    if (value !== undefined && value !== null && !isValidIsoTimestamp(value)) {
      return {
        valid: false,
        rejection: makeRowRejection(record, `${field} must be a valid ISO-8601 timestamp.`, field),
      };
    }
  }
  if (
    record.effective.effectiveStart !== undefined &&
    record.effective.effectiveStart !== null &&
    record.effective.effectiveEnd !== undefined &&
    record.effective.effectiveEnd !== null
  ) {
    if (Date.parse(record.effective.effectiveEnd) <= Date.parse(record.effective.effectiveStart)) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          'effective.effectiveEnd must be strictly after effective.effectiveStart.',
          'effective.effectiveEnd'
        ),
      };
    }
  }

  // Enforce effectiveDateBasis semantics (PRD §2, F008):
  //   - `source_effective` requires at least effectiveAt or effectiveStart.
  //   - `first_observed` must never backdate before observedAt; when neither
  //     effectiveAt nor effectiveStart is supplied, anchor effectiveAt to observedAt.
  const observedMs = Date.parse(record.observedAt);
  const hasEffectiveAt =
    record.effective.effectiveAt !== undefined && record.effective.effectiveAt !== null;
  const hasEffectiveStart =
    record.effective.effectiveStart !== undefined && record.effective.effectiveStart !== null;

  let normalizedEffectiveAt: string | null = hasEffectiveAt
    ? record.effective.effectiveAt!
    : null;
  const normalizedEffectiveStart: string | null = hasEffectiveStart
    ? record.effective.effectiveStart!
    : null;
  const normalizedEffectiveEnd: string | null =
    record.effective.effectiveEnd !== undefined && record.effective.effectiveEnd !== null
      ? record.effective.effectiveEnd
      : null;

  if (record.effective.effectiveDateBasis === 'source_effective') {
    if (!hasEffectiveAt && !hasEffectiveStart) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          'effectiveDateBasis "source_effective" requires effectiveAt or effectiveStart.',
          'effective.effectiveAt'
        ),
      };
    }
  } else if (record.effective.effectiveDateBasis === 'first_observed') {
    if (hasEffectiveAt && Date.parse(record.effective.effectiveAt!) < observedMs) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          'effectiveDateBasis "first_observed" must not backdate effectiveAt before observedAt.',
          'effective.effectiveAt'
        ),
      };
    }
    if (hasEffectiveStart && Date.parse(record.effective.effectiveStart!) < observedMs) {
      return {
        valid: false,
        rejection: makeRowRejection(
          record,
          'effectiveDateBasis "first_observed" must not backdate effectiveStart before observedAt.',
          'effective.effectiveStart'
        ),
      };
    }
    if (!hasEffectiveAt && !hasEffectiveStart) {
      normalizedEffectiveAt = new Date(observedMs).toISOString();
    }
  }

  const trimmedRevision =
    typeof record.sourceRevision === 'string' && record.sourceRevision.trim().length > 0
      ? record.sourceRevision.trim()
      : null;

  return {
    valid: true,
    normalized: {
      ...record,
      subject: {
        ...record.subject,
        externalId: record.subject.externalId.trim(),
      },
      effective: {
        ...record.effective,
        effectiveAt: normalizedEffectiveAt,
        effectiveStart: normalizedEffectiveStart,
        effectiveEnd: normalizedEffectiveEnd,
      },
      quantityValue: normalizedQuantity,
      unitAmount: normalizedUnitAmount,
      totalAmount: normalizedTotalAmount,
      currencyCode: currency,
      sourceEvidenceRef: record.sourceEvidenceRef.trim(),
      sourceRevision: trimmedRevision,
      contentFingerprint: record.contentFingerprint.trim(),
    } as MarketplaceNormalizedRecord,
  };
}

export interface ValidatedMarketplacePage {
  readonly validRecords: readonly MarketplaceNormalizedRecord[];
  readonly rowRejections: readonly MarketplaceRowRejection[];
}

export function validateMarketplaceReaderResponse(
  response: MarketplaceReaderResponse,
  context: {
    source: Pick<MarketplaceSourceRow, 'account_scope' | 'provider_namespace' | 'stream_key'>;
    provider: Pick<MarketplaceProviderRegistration, 'providerKey' | 'measures'>;
    stream: MarketplaceStreamDescriptor;
    pageSize: number;
  }
): ValidatedMarketplacePage {
  if (!response || typeof response !== 'object') {
    throw new MarketplaceResponseValidationError(
      'invalid_response',
      'Reader returned a null or non-object response.'
    );
  }
  if (!response.coverage || typeof response.coverage !== 'object') {
    throw new MarketplaceResponseValidationError(
      'invalid_coverage',
      'Reader response is missing coverage descriptor.'
    );
  }
  if (
    response.coverage.accountScope !== context.source.account_scope ||
    response.coverage.providerNamespace !== context.source.provider_namespace ||
    response.coverage.streamKey !== context.source.stream_key
  ) {
    throw new MarketplaceResponseValidationError(
      'coverage_scope_mismatch',
      `Reader response coverage (${response.coverage.accountScope}/${response.coverage.providerNamespace}/${response.coverage.streamKey}) does not match requested stream (${context.source.account_scope}/${context.source.provider_namespace}/${context.source.stream_key}).`
    );
  }
  if (
    typeof response.mode !== 'string' ||
    !VALID_FEED_MODES.has(response.mode) ||
    !context.stream.feedModes.includes(response.mode)
  ) {
    throw new MarketplaceResponseValidationError(
      'unsupported_feed_mode',
      `Reader response mode "${String(response.mode)}" is not declared by stream "${context.stream.streamKey}".`
    );
  }
  if (typeof response.completeness !== 'string' || !VALID_COMPLETENESS.has(response.completeness)) {
    throw new MarketplaceResponseValidationError(
      'invalid_completeness',
      `Reader response completeness "${String(response.completeness)}" is invalid.`
    );
  }
  if (!Array.isArray(response.records)) {
    throw new MarketplaceResponseValidationError(
      'invalid_records',
      'Reader response records must be an array.'
    );
  }
  if (response.records.length > context.pageSize) {
    throw new MarketplaceResponseValidationError(
      'page_size_exceeded',
      `Reader returned ${response.records.length} records, exceeding bounded pageSize ${context.pageSize}.`
    );
  }
  if (response.nextCheckpoint !== null && typeof response.nextCheckpoint !== 'string') {
    throw new MarketplaceResponseValidationError(
      'invalid_checkpoint',
      'Reader response nextCheckpoint must be a string or null.'
    );
  }

  const measuresByKey = new Map(context.provider.measures.map((m) => [m.measure, m] as const));
  const streamMeasures = new Set(context.stream.measures);
  const streamFamilies = new Set(context.stream.entityFamilies);

  const validRecords: MarketplaceNormalizedRecord[] = [];
  const rowRejections: MarketplaceRowRejection[] = [];

  if (Array.isArray(response.rowRejections)) {
    for (const rej of response.rowRejections) {
      if (!rej || typeof rej !== 'object') continue;
      rowRejections.push({
        code: 'row_rejection',
        sourceEvidenceRef:
          typeof rej.sourceEvidenceRef === 'string' && rej.sourceEvidenceRef.trim().length > 0
            ? rej.sourceEvidenceRef.trim()
            : 'unknown_evidence_ref',
        externalId: rej.externalId ?? null,
        entityFamily: rej.entityFamily ?? null,
        reason:
          typeof rej.reason === 'string' && rej.reason.trim().length > 0
            ? rej.reason.trim()
            : 'Row rejected by reader.',
        field: rej.field ?? null,
        ...(rej.details ? { details: rej.details } : {}),
      });
    }
  }

  for (const record of response.records) {
    const check = validateRecordPayload(record, {
      source: context.source,
      stream: context.stream,
      measuresByKey,
      streamMeasures,
      streamFamilies,
    });
    if (check.valid) {
      validRecords.push(check.normalized);
    } else if ('rejection' in check) {
      rowRejections.push(check.rejection);
    }
  }

  return { validRecords, rowRejections };
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function computeRetryDelayMs(
  retryIndex: number,
  retryBaseDelayMs: number,
  retryAfterMs?: number
): number {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, MAX_MARKETPLACE_RETRY_DELAY_MS);
  }
  const exponential = retryBaseDelayMs * Math.pow(2, retryIndex);
  return Math.min(exponential, MAX_MARKETPLACE_RETRY_DELAY_MS);
}

/**
 * Single tenant-authorized marketplace reader runner.
 *
 * Orchestrates:
 *   1. Tenant-scoped connection & source authorization + provider/stream checks.
 *   2. Bounded credential reference validation & preflight resolution (never stored/logged).
 *   3. Single-writer stream lease acquisition & expired-lease crash recovery.
 *   4. Bounded snapshot/delta pagination with retryable backoff & explicit error classification.
 *   5. Per-page staging + atomic transactional commit (CAS checkpoint + upserted identities +
 *      deduplicated observations + durable row rejections + run progress).
 */
export async function runMarketplaceReader(
  input: RunMarketplaceReaderInput
): Promise<MarketplaceReaderRunResult> {
  const {
    conn,
    tenant,
    connectionId,
    sourceId,
    registry = defaultMarketplaceProviderRegistry,
    jobId = null,
    workerId = `worker-${randomUUID().slice(0, 8)}`,
    now: nowFn = () => new Date(),
    sleep = defaultSleep,
    resolveSecret = resolveMarketplaceConnectionSecret,
    hooks,
  } = input;

  if (!tenant?.trim() || !connectionId?.trim() || !sourceId?.trim()) {
    throw new MarketplaceRunnerConfigurationError(
      'invalid_input',
      'tenant, connectionId, and sourceId are required.'
    );
  }

  const { pageSize, maxPages, maxRetries, retryBaseDelayMs, leaseTtlMs } =
    validateBoundedPagination(input);

  // 1. Tenant-scoped connection & source authorization.
  const connection = await getMarketplaceConnection(conn, tenant, connectionId);
  if (!connection) {
    throw new MarketplaceRunnerConfigurationError(
      'connection_not_found',
      `Marketplace connection "${connectionId}" was not found for tenant "${tenant}".`
    );
  }
  if (connection.status !== 'active') {
    throw new MarketplaceRunnerConfigurationError(
      'connection_inactive',
      `Marketplace connection "${connectionId}" has status "${connection.status}" and cannot run ingestion.`
    );
  }

  const source = await getMarketplaceSource(conn, tenant, connectionId, sourceId);
  if (!source) {
    throw new MarketplaceRunnerConfigurationError(
      'source_not_found',
      `Marketplace source "${sourceId}" was not found for connection "${connectionId}".`
    );
  }
  if (source.status !== 'active') {
    throw new MarketplaceRunnerConfigurationError(
      'source_inactive',
      `Marketplace source "${sourceId}" has status "${source.status}" and cannot run ingestion.`
    );
  }

  const provider = registry.getProvider(connection.provider_key);
  if (!provider) {
    throw new MarketplaceRunnerConfigurationError(
      'provider_not_registered',
      `Marketplace provider "${connection.provider_key}" is not registered.`
    );
  }
  if (provider.contractVersion !== connection.contract_version) {
    throw new MarketplaceRunnerConfigurationError(
      'contract_version_mismatch',
      `Connection "${connectionId}" requires contract version "${connection.contract_version}", but registered provider "${provider.providerKey}" implements "${provider.contractVersion}".`
    );
  }

  const stream = provider.streams.find(
    (s) => s.streamKey === source.stream_key && s.readerKind === source.reader_kind
  );
  if (!stream) {
    throw new MarketplaceRunnerConfigurationError(
      'stream_not_declared',
      `Provider "${provider.providerKey}" does not declare stream "${source.stream_key}" for reader kind "${source.reader_kind}".`
    );
  }
  if (!stream.feedModes.includes(source.feed_mode)) {
    throw new MarketplaceRunnerConfigurationError(
      'unsupported_feed_mode',
      `Stream "${stream.streamKey}" on provider "${provider.providerKey}" does not support feed mode "${source.feed_mode}".`
    );
  }

  const reader = registry.getReader(connection.provider_key, source.reader_kind);
  if (!reader) {
    throw new MarketplaceRunnerConfigurationError(
      'reader_not_registered',
      `Provider "${provider.providerKey}" has no registered "${source.reader_kind}" reader.`
    );
  }

  // 2. Bounded credential validation & preflight resolution.
  // Resolved values are held strictly in memory to verify availability and to
  // scrub accidental leaks; they are NEVER written to DB or logs.
  const resolvedSecretsForScrubbing = new Set<string>();
  let boundedCredentialSecretRefs: Readonly<Record<string, string>>;
  try {
    boundedCredentialSecretRefs = buildBoundedCredentialSecretRefs(
      provider,
      connection.credential_secret_refs
    );
    for (const req of provider.credentialRequirements) {
      if (boundedCredentialSecretRefs[req.key]) {
        const resolved = await resolveSecret(tenant, boundedCredentialSecretRefs, req.key);
        if (typeof resolved !== 'string' || resolved.trim().length === 0) {
          throw new MarketplaceReaderError({
            code: 'invalid_credentials',
            message: `Resolved secret for credential key "${req.key}" was empty.`,
            credentialKey: req.key,
          });
        }
        resolvedSecretsForScrubbing.add(resolved.trim());
      }
    }
  } catch (error) {
    const now = nowFn();
    const existingCheckpoint = await getMarketplaceStreamCheckpoint(
      conn,
      tenant,
      connectionId,
      sourceId
    );
    const rawMessage =
      error instanceof Error ? error.message : 'Marketplace credential validation failed.';
    const scrubbedMessage = scrubMarketplaceSecrets(rawMessage, resolvedSecretsForScrubbing);
    const failedRun = await insertMarketplaceIngestionRun(conn, tenant, {
      connectionId,
      sourceId,
      jobId,
      workerId,
      status: 'failed_auth',
      feedMode: source.feed_mode,
      startingCheckpoint: existingCheckpoint?.checkpoint ?? null,
      startingCheckpointVersion: existingCheckpoint ? String(existingCheckpoint.checkpoint_version) : '0',
      committedCheckpoint: existingCheckpoint?.checkpoint ?? null,
      committedCheckpointVersion: existingCheckpoint
        ? String(existingCheckpoint.checkpoint_version)
        : null,
      failureCode: 'invalid_credentials',
      failureMessage: scrubbedMessage,
      startedAt: now,
      completedAt: now,
    });
    await recordMarketplaceScopeRunStatus(conn, tenant, source, {
      runId: failedRun.run_id,
      runStatus: 'failed_auth',
      failureCode: 'invalid_credentials',
      now,
    });
    return {
      runId: failedRun.run_id,
      tenant,
      connectionId,
      sourceId,
      status: 'failed_auth',
      startingCheckpoint: failedRun.starting_checkpoint,
      startingCheckpointVersion: String(failedRun.starting_checkpoint_version),
      committedCheckpoint: failedRun.committed_checkpoint,
      committedCheckpointVersion:
        failedRun.committed_checkpoint_version !== null
          ? String(failedRun.committed_checkpoint_version)
          : null,
      pagesProcessed: 0,
      recordsAccepted: 0,
      recordsDeduplicated: 0,
      recordsRejected: 0,
      inferredRemovals: 0,
      attemptCount: 1,
      truncatedByMaxPages: false,
      supersededRunIds: [],
      failureCode: 'invalid_credentials',
      failureMessage: scrubbedMessage,
    };
  }

  const connectionRef: MarketplaceConnectionRef = Object.freeze({
    connectionId: connection.connection_id,
    providerKey: connection.provider_key,
    contractVersion: connection.contract_version as MarketplaceContractVersion,
    displayName: connection.display_name,
    credentialSecretRefs: boundedCredentialSecretRefs,
    config: Object.freeze({ ...(connection.config ?? {}) }),
  });

  // 3. Acquire stream lease + recover any abandoned/crashed runs atomically.
  const runId = randomUUID();
  const startTime = nowFn();
  const initialLeaseExpiry = new Date(startTime.getTime() + leaseTtlMs);

  const acquisition = await withTransaction(conn, async (trx) => {
    await ensureMarketplaceStreamCheckpoint(trx, tenant, connectionId, sourceId, startTime);
    const checkpointRow = await getMarketplaceStreamCheckpoint(
      trx,
      tenant,
      connectionId,
      sourceId,
      { forUpdate: true }
    );
    if (!checkpointRow) {
      throw new Error('Failed to initialize marketplace stream checkpoint row.');
    }

    const activeRunId = checkpointRow.active_run_id;
    const leaseExpiresAt = checkpointRow.lease_expires_at
      ? new Date(checkpointRow.lease_expires_at)
      : null;
    const leaseIsLive =
      activeRunId !== null &&
      leaseExpiresAt !== null &&
      leaseExpiresAt.getTime() > startTime.getTime();

    if (leaseIsLive) {
      const conflictMessage = `Stream "${source.stream_key}" is currently locked by active run "${activeRunId}".`;
      const conflictRun = await insertMarketplaceIngestionRun(trx, tenant, {
        runId,
        connectionId,
        sourceId,
        jobId,
        workerId,
        status: 'failed_conflict',
        feedMode: source.feed_mode,
        startingCheckpoint: checkpointRow.checkpoint,
        startingCheckpointVersion: String(checkpointRow.checkpoint_version),
        committedCheckpoint: checkpointRow.checkpoint,
        committedCheckpointVersion: String(checkpointRow.checkpoint_version),
        failureCode: 'stream_lease_conflict',
        failureMessage: conflictMessage,
        startedAt: startTime,
        completedAt: startTime,
        metadata: { conflictingRunId: activeRunId },
      });
      return {
        acquired: false as const,
        checkpointRow,
        runRow: conflictRun,
        supersededRunIds: [] as string[],
      };
    }

    const supersededRunIds = await markAbandonedMarketplaceRunsInterrupted(
      trx,
      tenant,
      connectionId,
      sourceId,
      runId,
      startTime
    );
    if (supersededRunIds.length > 0) {
      await abortUncommittedMarketplaceStagedPages(
        trx,
        tenant,
        connectionId,
        supersededRunIds,
        'superseded_after_process_loss',
        startTime
      );
    }

    const runRow = await insertMarketplaceIngestionRun(trx, tenant, {
      runId,
      connectionId,
      sourceId,
      jobId,
      workerId,
      status: 'running',
      feedMode: source.feed_mode,
      startingCheckpoint: checkpointRow.checkpoint,
      startingCheckpointVersion: String(checkpointRow.checkpoint_version),
      committedCheckpoint: checkpointRow.checkpoint,
      committedCheckpointVersion: String(checkpointRow.checkpoint_version),
      startedAt: startTime,
      metadata: {
        pageSize,
        maxPages,
        ...(supersededRunIds.length > 0 ? { supersededRunIds } : {}),
      },
    });

    const [lockedCheckpoint] = await marketplaceTables(trx, tenant)
      .streamCheckpoints()
      .where({ connection_id: connectionId, source_id: sourceId })
      .update({
        active_run_id: runId,
        lease_owner: workerId,
        lease_acquired_at: startTime,
        lease_heartbeat_at: startTime,
        lease_expires_at: initialLeaseExpiry,
        updated_at: startTime,
      })
      .returning('*');

    return {
      acquired: true as const,
      checkpointRow: lockedCheckpoint,
      runRow,
      supersededRunIds,
    };
  });

  if (!acquisition.acquired) {
    return {
      runId: acquisition.runRow.run_id,
      tenant,
      connectionId,
      sourceId,
      status: 'failed_conflict',
      startingCheckpoint: acquisition.runRow.starting_checkpoint,
      startingCheckpointVersion: String(acquisition.runRow.starting_checkpoint_version),
      committedCheckpoint: acquisition.runRow.committed_checkpoint,
      committedCheckpointVersion:
        acquisition.runRow.committed_checkpoint_version !== null
          ? String(acquisition.runRow.committed_checkpoint_version)
          : null,
      pagesProcessed: 0,
      recordsAccepted: 0,
      recordsDeduplicated: 0,
      recordsRejected: 0,
      inferredRemovals: 0,
      attemptCount: 1,
      truncatedByMaxPages: false,
      supersededRunIds: [],
      failureCode: 'stream_lease_conflict',
      failureMessage: acquisition.runRow.failure_message,
    };
  }

  // 4. Bounded page loop with staging, retries, and atomic CAS commits.
  const startingCheckpoint = acquisition.checkpointRow.checkpoint;
  const startingCheckpointVersion = String(acquisition.checkpointRow.checkpoint_version);
  let currentCheckpoint = startingCheckpoint;
  let currentVersion = BigInt(startingCheckpointVersion);
  let pagesProcessed = 0;
  let recordsAccepted = 0;
  let recordsDeduplicated = 0;
  let recordsRejected = 0;
  let inferredRemovals = 0;
  let totalAttempts = 0;
  let truncatedByMaxPages = false;
  let leaseHeld = true;

  const finalizeFailure = async (params: {
    status: MarketplaceIngestionRunStatus;
    failureCode: string;
    failureMessage: string;
    releaseLease: boolean;
  }): Promise<MarketplaceReaderRunResult> => {
    const finishedAt = nowFn();
    const scrubbedMessage = scrubMarketplaceSecrets(
      params.failureMessage,
      resolvedSecretsForScrubbing
    );
    await updateMarketplaceIngestionRun(conn, tenant, connectionId, runId, {
      status: params.status,
      committedCheckpoint: currentCheckpoint,
      committedCheckpointVersion: String(currentVersion),
      pagesProcessed,
      recordsAccepted,
      recordsDeduplicated,
      recordsRejected,
      attemptCount: Math.max(1, totalAttempts),
      failureCode: params.failureCode,
      failureMessage: scrubbedMessage,
      heartbeatAt: finishedAt,
      completedAt: finishedAt,
      updatedAt: finishedAt,
    });
    if (params.status !== 'failed_conflict') {
      await recordMarketplaceScopeRunStatus(conn, tenant, source, {
        runId,
        runStatus: params.status,
        failureCode: params.failureCode,
        now: finishedAt,
      });
    }
    if (params.releaseLease && leaseHeld) {
      await releaseMarketplaceStreamLease(conn, tenant, connectionId, sourceId, runId, finishedAt);
      leaseHeld = false;
    }
    return {
      runId,
      tenant,
      connectionId,
      sourceId,
      status: params.status,
      startingCheckpoint,
      startingCheckpointVersion,
      committedCheckpoint: currentCheckpoint,
      committedCheckpointVersion: String(currentVersion),
      pagesProcessed,
      recordsAccepted,
      recordsDeduplicated,
      recordsRejected,
      inferredRemovals,
      attemptCount: Math.max(1, totalAttempts),
      truncatedByMaxPages: false,
      supersededRunIds: acquisition.supersededRunIds,
      failureCode: params.failureCode,
      failureMessage: scrubbedMessage,
    };
  };

  try {
    for (let pageSequence = 1; pageSequence <= maxPages; pageSequence += 1) {
      const requestedCheckpoint = currentCheckpoint;
      const expectedVersionStr = String(currentVersion);
      const nextVersionStr = String(currentVersion + BigInt(1));

      const pageRequest: MarketplaceReaderRequest = Object.freeze({
        tenant,
        connection: connectionRef,
        accountScope: source.account_scope,
        providerNamespace: source.provider_namespace,
        streamKey: source.stream_key,
        checkpoint: requestedCheckpoint,
        pageSize,
      });

      // Fetch page with bounded retries for explicit `retryable` errors.
      let response: MarketplaceReaderResponse | null = null;
      let retryIndex = 0;
      while (response === null) {
        totalAttempts += 1;
        try {
          response = await reader.readPage(pageRequest);
        } catch (err) {
          if (err instanceof MarketplaceSimulatedProcessLossError) {
            throw err;
          }
          if (err instanceof MarketplaceReaderError) {
            if (err.code === 'retryable') {
              if (retryIndex < maxRetries) {
                const delayMs = computeRetryDelayMs(
                  retryIndex,
                  retryBaseDelayMs,
                  err.details.code === 'retryable' ? err.details.retryAfterMs : undefined
                );
                retryIndex += 1;
                await updateMarketplaceIngestionRun(conn, tenant, connectionId, runId, {
                  attemptCount: totalAttempts,
                  heartbeatAt: nowFn(),
                  updatedAt: nowFn(),
                });
                await sleep(delayMs);
                continue;
              }
              return await finalizeFailure({
                status: 'failed_retryable',
                failureCode: 'retryable',
                failureMessage: err.message,
                releaseLease: true,
              });
            }
            if (err.code === 'invalid_credentials') {
              return await finalizeFailure({
                status: 'failed_auth',
                failureCode: 'invalid_credentials',
                failureMessage: err.message,
                releaseLease: true,
              });
            }
            if (err.code === 'unsupported_measure') {
              return await finalizeFailure({
                status: 'failed_validation',
                failureCode: 'unsupported_measure',
                failureMessage: err.message,
                releaseLease: true,
              });
            }
            if (err.code === 'row_rejection' && err.details.code === 'row_rejection') {
              const rej = err.details.rowRejection;
              const now = nowFn();
              await insertMarketplaceRowRejections(
                conn,
                tenant,
                [
                  {
                    connectionId,
                    sourceId,
                    runId,
                    stagedPageId: null,
                    sourceEvidenceRef: scrubMarketplaceSecrets(
                      rej.sourceEvidenceRef,
                      resolvedSecretsForScrubbing
                    ),
                    externalId: rej.externalId ?? null,
                    entityFamily: rej.entityFamily ?? null,
                    reason: scrubMarketplaceSecrets(rej.reason, resolvedSecretsForScrubbing),
                    field: rej.field ?? null,
                    details: (scrubMarketplaceRecord(
                      rej.details ?? {},
                      resolvedSecretsForScrubbing
                    ) ?? {}) as Record<string, unknown>,
                  },
                ],
                now
              );
              recordsRejected += 1;
              return await finalizeFailure({
                status: 'failed_validation',
                failureCode: 'row_rejection',
                failureMessage: err.message,
                releaseLease: true,
              });
            }
          }
          // Unexpected non-contract exception from reader.
          return await finalizeFailure({
            status: 'failed_validation',
            failureCode: 'unexpected_reader_error',
            failureMessage: err instanceof Error ? err.message : String(err),
            releaseLease: true,
          });
        }
      }

      // Validate response and separate valid records from durable row rejections.
      let validated: ValidatedMarketplacePage;
      try {
        validated = validateMarketplaceReaderResponse(response, {
          source,
          provider,
          stream,
          pageSize,
        });
      } catch (err) {
        if (err instanceof MarketplaceReaderError && err.code === 'unsupported_measure') {
          return await finalizeFailure({
            status: 'failed_validation',
            failureCode: 'unsupported_measure',
            failureMessage: err.message,
            releaseLease: true,
          });
        }
        if (err instanceof MarketplaceResponseValidationError) {
          return await finalizeFailure({
            status: 'failed_validation',
            failureCode: err.failureCode,
            failureMessage: err.message,
            releaseLease: true,
          });
        }
        return await finalizeFailure({
          status: 'failed_validation',
          failureCode: 'response_validation_error',
          failureMessage: err instanceof Error ? err.message : String(err),
          releaseLease: true,
        });
      }

      // Stage page before atomic commit so crash recovery sees uncommitted state.
      const stagedAt = nowFn();
      const stagedPage = await insertMarketplaceStagedPage(conn, tenant, {
        connectionId,
        sourceId,
        runId,
        pageSequence,
        requestedCheckpoint,
        expectedCheckpointVersion: expectedVersionStr,
        nextCheckpoint: response.nextCheckpoint,
        feedMode: response.mode,
        completeness: response.completeness,
        coverageScope: response.coverage as unknown as Record<string, unknown>,
        recordCount: response.records.length,
        stagedAt,
      });

      await hooks?.afterPageStaged?.({
        runId,
        pageSequence,
        stagedPageId: stagedPage.staged_page_id,
        requestedCheckpoint,
        expectedCheckpointVersion: expectedVersionStr,
        nextCheckpoint: response.nextCheckpoint,
      });

      await hooks?.beforePageCommit?.({
        runId,
        pageSequence,
        stagedPageId: stagedPage.staged_page_id,
        requestedCheckpoint,
        expectedCheckpointVersion: expectedVersionStr,
        nextCheckpoint: response.nextCheckpoint,
      });

      // Atomic page commit: CAS checkpoint + identities + deduplicated observations +
      // durable row rejections + staged page commit + run progress.
      const commitNow = nowFn();
      const renewedLeaseExpiry = new Date(commitNow.getTime() + leaseTtlMs);
      let pageAccepted = 0;
      let pageDeduplicated = 0;
      let pageInferredRemovals = 0;
      const pageRejected = validated.rowRejections.length;
      const willTruncateByMaxPages =
        pageSequence === maxPages && response.nextCheckpoint !== null;

      try {
        await withTransaction(conn, async (trx) => {
          const updatedCheckpoint = await tryCommitMarketplaceCheckpointCas(trx, tenant, {
            connectionId,
            sourceId,
            runId,
            expectedCheckpoint: requestedCheckpoint,
            expectedCheckpointVersion: expectedVersionStr,
            nextCheckpoint: response!.nextCheckpoint,
            nextCheckpointVersion: nextVersionStr,
            feedMode: response!.mode,
            completeness: response!.completeness,
            coverageScope: response!.coverage as unknown as Record<string, unknown>,
            now: commitNow,
            leaseExpiresAt: renewedLeaseExpiry,
          });

          if (!updatedCheckpoint) {
            throw new MarketplaceCheckpointConflictError(
              `Checkpoint compare-and-set failed for stream "${source.stream_key}" at version ${expectedVersionStr}.`
            );
          }

          const committedObservations: MarketplaceObservationRow[] = [];
          const observedEntries: MarketplaceObservedPageEntry[] = [];
          const existingObsByIdentityMeasure = new Map<string, MarketplaceObservationRow[]>();

          for (const record of validated.validRecords) {
            const identityRow = await upsertMarketplaceExternalIdentity(trx, tenant, {
              connectionId,
              accountScope: record.subject.accountScope,
              providerNamespace: record.subject.providerNamespace,
              entityFamily: record.entityFamily,
              externalId: record.subject.externalId,
              displayName: record.subject.displayName,
              externalParentId: record.subject.externalParentId,
              termMetadata: record.term
                ? ({ ...record.term } as Record<string, unknown>)
                : undefined,
              firstObservedAt: record.observedAt,
              lastObservedAt: record.observedAt,
              now: commitNow,
            });

            const identityMeasureKey = `${identityRow.identity_id}::${record.measure}`;
            let existingForMeasure = existingObsByIdentityMeasure.get(identityMeasureKey);
            if (!existingForMeasure) {
              existingForMeasure = await marketplaceTables(trx, tenant)
                .observations()
                .where({
                  connection_id: connectionId,
                  identity_id: identityRow.identity_id,
                  measure: record.measure,
                })
                .orderBy('observed_at', 'asc');
              existingObsByIdentityMeasure.set(identityMeasureKey, existingForMeasure);
            }

            const temporalClassification = classifyObservationTemporalIngestion(
              {
                effective_at: record.effective.effectiveAt ?? null,
                effective_start: record.effective.effectiveStart ?? null,
                effective_end: record.effective.effectiveEnd ?? null,
                effective_date_basis: record.effective.effectiveDateBasis,
                observed_at: record.observedAt,
                value_status: record.valueStatus,
              },
              existingForMeasure
            );

            const scrubbedUserMetadata = (scrubMarketplaceRecord(
              record.metadata ?? {},
              resolvedSecretsForScrubbing
            ) ?? {}) as Record<string, unknown>;
            const payloadMetadata: Record<string, unknown> = {
              ...scrubbedUserMetadata,
              _marketplace: {
                provenance: temporalClassification.provenance,
                removalReason: temporalClassification.removalReason,
                runId,
                isLateArrival: temporalClassification.isLateArrival,
                isOutOfOrderObservedAt: temporalClassification.isOutOfOrderObservedAt,
                isEffectiveRevision: temporalClassification.isEffectiveRevision,
                supersededObservationIds: temporalClassification.supersededObservationIds,
              },
            };

            const inserted = await insertMarketplaceObservationDeduplicated(trx, tenant, {
              connectionId,
              sourceId,
              identityId: identityRow.identity_id,
              entityFamily: record.entityFamily,
              measure: record.measure,
              unit: record.unit,
              quantityValue: record.quantityValue ?? null,
              unitAmount: record.unitAmount ?? null,
              totalAmount: record.totalAmount ?? null,
              currencyCode: record.currencyCode ?? null,
              billingTerm: record.term?.billingTerm ?? null,
              commitmentTerm: record.term?.commitmentTerm ?? null,
              renewalAt: record.term?.renewalAt ?? null,
              cancellationDeadlineAt: record.term?.cancellationDeadlineAt ?? null,
              effectiveAt: record.effective.effectiveAt ?? null,
              effectiveStart: record.effective.effectiveStart ?? null,
              effectiveEnd: record.effective.effectiveEnd ?? null,
              effectiveDateBasis: record.effective.effectiveDateBasis,
              observedAt: record.observedAt,
              sourceEvidenceRef: record.sourceEvidenceRef,
              sourceRevision: record.sourceRevision ?? null,
              contentFingerprint: record.contentFingerprint,
              valueStatus: record.valueStatus,
              completeness: response!.completeness,
              coverageScope: response!.coverage as unknown as Record<string, unknown>,
              payloadMetadata,
            });

            if (inserted.inserted && inserted.row) {
              pageAccepted += 1;
              committedObservations.push(inserted.row);
              existingForMeasure.push(inserted.row);
            } else {
              pageDeduplicated += 1;
            }

            observedEntries.push({
              identity: identityRow,
              entityFamily: record.entityFamily,
              measure: record.measure,
              valueStatus: record.valueStatus,
              observedAt: record.observedAt,
              inserted: inserted.inserted,
              observation: inserted.row,
            });
          }

          if (validated.rowRejections.length > 0) {
            await insertMarketplaceRowRejections(
              trx,
              tenant,
              validated.rowRejections.map((rej) => ({
                connectionId,
                sourceId,
                runId,
                stagedPageId: stagedPage.staged_page_id,
                sourceEvidenceRef: scrubMarketplaceSecrets(
                  rej.sourceEvidenceRef,
                  resolvedSecretsForScrubbing
                ),
                externalId: rej.externalId ?? null,
                entityFamily: rej.entityFamily ?? null,
                reason: scrubMarketplaceSecrets(rej.reason, resolvedSecretsForScrubbing),
                field: rej.field ?? null,
                details: (scrubMarketplaceRecord(
                  rej.details ?? {},
                  resolvedSecretsForScrubbing
                ) ?? {}) as Record<string, unknown>,
              })),
              commitNow
            );
          }

          // S3 default coverage, multi-page snapshot sweep tracking, absence-based removal
          // inference, and identity status reconciliation inside the atomic page-commit tx.
          const coverageCommit = await commitMarketplacePageCoverageAndRemovals(trx, tenant, {
            connection,
            source,
            stream,
            runId,
            pageSequence,
            requestedCheckpoint,
            response: response!,
            observedEntries,
            rowRejectionCount: validated.rowRejections.length,
            willTruncateByMaxPages,
            now: commitNow,
          });
          pageInferredRemovals = coverageCommit.inferredRemovals.length;

          await hooks?.onPageCommitExtension?.(trx, {
            tenant,
            connection,
            source,
            runId,
            stagedPageId: stagedPage.staged_page_id,
            pageSequence,
            response: response!,
            validRecords: validated.validRecords,
            committedObservations,
            inferredRemovals: coverageCommit.inferredRemovals,
            now: commitNow,
          });

          await markMarketplaceStagedPageCommitted(
            trx,
            tenant,
            connectionId,
            stagedPage.staged_page_id,
            {
              acceptedCount: pageAccepted,
              deduplicatedCount: pageDeduplicated,
              rejectedCount: pageRejected,
            },
            commitNow
          );

          await updateMarketplaceIngestionRun(trx, tenant, connectionId, runId, {
            committedCheckpoint: response!.nextCheckpoint,
            committedCheckpointVersion: nextVersionStr,
            pagesProcessed: pagesProcessed + 1,
            recordsAccepted: recordsAccepted + pageAccepted,
            recordsDeduplicated: recordsDeduplicated + pageDeduplicated,
            recordsRejected: recordsRejected + pageRejected,
            attemptCount: Math.max(1, totalAttempts),
            heartbeatAt: commitNow,
            updatedAt: commitNow,
          });
        });
      } catch (err) {
        if (err instanceof MarketplaceSimulatedProcessLossError) {
          throw err;
        }
        const abortNow = nowFn();
        if (err instanceof MarketplaceCheckpointConflictError) {
          await markMarketplaceStagedPageAborted(
            conn,
            tenant,
            connectionId,
            stagedPage.staged_page_id,
            'checkpoint_cas_conflict',
            abortNow
          );
          leaseHeld = false; // Another worker superseded or holds the lease.
          return await finalizeFailure({
            status: 'failed_conflict',
            failureCode: 'checkpoint_conflict',
            failureMessage: err.message,
            releaseLease: false,
          });
        }
        await markMarketplaceStagedPageAborted(
          conn,
          tenant,
          connectionId,
          stagedPage.staged_page_id,
          'commit_transaction_failed',
          abortNow
        );
        return await finalizeFailure({
          status: 'failed_validation',
          failureCode: 'commit_failed',
          failureMessage: err instanceof Error ? err.message : String(err),
          releaseLease: true,
        });
      }

      // Page committed cleanly — advance in-memory cursors.
      currentCheckpoint = response.nextCheckpoint;
      currentVersion = BigInt(nextVersionStr);
      pagesProcessed += 1;
      recordsAccepted += pageAccepted;
      recordsDeduplicated += pageDeduplicated;
      recordsRejected += pageRejected;
      inferredRemovals += pageInferredRemovals;

      await hooks?.afterPageCommitted?.({
        runId,
        pageSequence,
        stagedPageId: stagedPage.staged_page_id,
        committedCheckpoint: currentCheckpoint,
        committedCheckpointVersion: nextVersionStr,
        acceptedCount: pageAccepted,
        deduplicatedCount: pageDeduplicated,
        rejectedCount: pageRejected,
      });

      // Stop when stream reports completion (`nextCheckpoint === null`) or steady cursor.
      if (response.nextCheckpoint === null) {
        break;
      }
      if (requestedCheckpoint !== null && response.nextCheckpoint === requestedCheckpoint) {
        break;
      }
      if (pageSequence === maxPages) {
        truncatedByMaxPages = true;
      }
    }

    const completedAt = nowFn();
    await updateMarketplaceIngestionRun(conn, tenant, connectionId, runId, {
      status: 'completed',
      committedCheckpoint: currentCheckpoint,
      committedCheckpointVersion: String(currentVersion),
      pagesProcessed,
      recordsAccepted,
      recordsDeduplicated,
      recordsRejected,
      attemptCount: Math.max(1, totalAttempts),
      heartbeatAt: completedAt,
      completedAt,
      metadata: {
        pageSize,
        maxPages,
        truncatedByMaxPages,
        inferredRemovals,
        ...(acquisition.supersededRunIds.length > 0
          ? { supersededRunIds: acquisition.supersededRunIds }
          : {}),
      },
      updatedAt: completedAt,
    });
    await recordMarketplaceScopeRunStatus(conn, tenant, source, {
      runId,
      runStatus: 'completed',
      now: completedAt,
    });
    if (leaseHeld) {
      await releaseMarketplaceStreamLease(conn, tenant, connectionId, sourceId, runId, completedAt);
      leaseHeld = false;
    }

    return {
      runId,
      tenant,
      connectionId,
      sourceId,
      status: 'completed',
      startingCheckpoint,
      startingCheckpointVersion,
      committedCheckpoint: currentCheckpoint,
      committedCheckpointVersion: String(currentVersion),
      pagesProcessed,
      recordsAccepted,
      recordsDeduplicated,
      recordsRejected,
      inferredRemovals,
      attemptCount: Math.max(1, totalAttempts),
      truncatedByMaxPages,
      supersededRunIds: acquisition.supersededRunIds,
      failureCode: null,
      failureMessage: null,
    };
  } catch (err) {
    if (err instanceof MarketplaceSimulatedProcessLossError) {
      // Simulate abrupt process termination: do NOT finalize run or release lease.
      throw err;
    }
    return await finalizeFailure({
      status: 'failed_validation',
      failureCode: 'unexpected_runner_error',
      failureMessage: err instanceof Error ? err.message : String(err),
      releaseLease: true,
    });
  }
}
