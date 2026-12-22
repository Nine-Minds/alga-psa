/**
 * Community Edition inert stub for the marketplace reader runner.
 * Refuses execution with `edition_unavailable`. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceProviderRegistryError,
  type MarketplaceNormalizedRecord,
  type MarketplaceProviderRegistration,
  type MarketplaceProviderRegistry,
  type MarketplaceReaderResponse,
  type MarketplaceRowRejection,
  type MarketplaceStreamDescriptor,
} from './contracts';
import type {
  MarketplaceConnectionRow,
  MarketplaceIngestionRunStatus,
  MarketplaceObservationRow,
  MarketplaceSourceRow,
} from './evidenceRepository';

const EDITION_ERROR_MESSAGE =
  'Marketplace reader runner is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export const DEFAULT_MARKETPLACE_PAGE_SIZE = 100;
export const MAX_MARKETPLACE_PAGE_SIZE = 500;
export const DEFAULT_MARKETPLACE_MAX_PAGES = 50;
export const MAX_MARKETPLACE_MAX_PAGES = 500;
export const DEFAULT_MARKETPLACE_MAX_RETRIES = 3;
export const DEFAULT_MARKETPLACE_RETRY_BASE_DELAY_MS = 250;
export const MAX_MARKETPLACE_RETRY_DELAY_MS = 30_000;
export const DEFAULT_MARKETPLACE_LEASE_TTL_MS = 60_000;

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

export class MarketplaceSimulatedProcessLossError extends Error {
  constructor(message = 'Simulated worker process loss') {
    super(message);
    this.name = 'MarketplaceSimulatedProcessLossError';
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

export interface ValidatedMarketplacePage {
  readonly validRecords: readonly MarketplaceNormalizedRecord[];
  readonly rowRejections: readonly MarketplaceRowRejection[];
}

export function validateBoundedPagination(_input: {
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
  return editionUnavailable();
}

export function buildBoundedCredentialSecretRefs(
  _provider: Pick<MarketplaceProviderRegistration, 'providerKey' | 'credentialRequirements'>,
  _rawSecretRefs: Readonly<Record<string, unknown>> | null | undefined
): Readonly<Record<string, string>> {
  return editionUnavailable();
}

export function validateMarketplaceReaderResponse(
  _response: MarketplaceReaderResponse,
  _context: {
    source: Pick<MarketplaceSourceRow, 'account_scope' | 'provider_namespace' | 'stream_key'>;
    provider: Pick<MarketplaceProviderRegistration, 'providerKey' | 'measures'>;
    stream: MarketplaceStreamDescriptor;
    pageSize: number;
  }
): ValidatedMarketplacePage {
  return editionUnavailable();
}

export async function runMarketplaceReader(
  _input: RunMarketplaceReaderInput
): Promise<MarketplaceReaderRunResult> {
  return editionUnavailable();
}
