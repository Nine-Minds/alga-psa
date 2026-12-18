/**
 * Community Edition inert stub for marketplace fixture providers.
 * Refuses execution with `edition_unavailable`. Imports nothing from `ee/`.
 */
import {
  MarketplaceProviderRegistryError,
  type MarketplaceCompleteness,
  type MarketplaceNormalizedRecord,
  type MarketplaceProviderRegistration,
  type MarketplaceReaderErrorDetails,
  type MarketplaceReaderRequest,
  type MarketplaceRowRejection,
} from './contracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace fixture providers are only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export const FIXTURE_PROCUREMENT_PROVIDER_KEY = 'fixture-procurement' as const;
export const FIXTURE_CONSUMPTION_PROVIDER_KEY = 'fixture-consumption' as const;
export const FIXTURE_COMBINED_PROVIDER_KEY = 'fixture-combined' as const;

export const FIXTURE_PROCUREMENT_SNAPSHOT_STREAM = 'procurement-snapshot' as const;
export const FIXTURE_PROCUREMENT_DELTA_STREAM = 'procurement-delta' as const;
export const FIXTURE_CONSUMPTION_SNAPSHOT_STREAM = 'consumption-snapshot' as const;
export const FIXTURE_CONSUMPTION_DELTA_STREAM = 'consumption-delta' as const;

export const FIXTURE_INITIAL_CHECKPOINT_KEY = '<initial>' as const;

export interface MarketplaceFixtureTransientFault {
  remaining: number;
  retryAfterMs?: number;
  message?: string;
  causeCode?: string;
}

export interface MarketplaceFixtureFaultConfig {
  transientFailuresByCheckpoint?: Record<string, MarketplaceFixtureTransientFault>;
  errorsByCheckpoint?: Record<string, MarketplaceReaderErrorDetails>;
  rowRejectionsByCheckpoint?: Record<string, readonly MarketplaceRowRejection[]>;
  extraRecordsByCheckpoint?: Record<string, readonly MarketplaceNormalizedRecord[]>;
  completenessByCheckpoint?: Record<string, MarketplaceCompleteness>;
  authoritativeByCheckpoint?: Record<string, boolean>;
  windowByCheckpoint?: Record<
    string,
    { readonly windowStart?: string | null; readonly windowEnd?: string | null }
  >;
  onReadPage?: (request: MarketplaceReaderRequest, callIndex: number) => Promise<void> | void;
}

export interface CreateFixtureProviderOptions {
  readonly providerKey?: string;
  readonly displayName?: string;
  readonly observedAt?: string;
  readonly faults?: MarketplaceFixtureFaultConfig;
  readonly customRecordsByStream?: Readonly<Record<string, readonly MarketplaceNormalizedRecord[]>>;
  readonly getRecordsForStream?: (params: {
    streamKey: string;
    accountScope: string;
    providerNamespace: string;
    checkpoint: string | null;
  }) => readonly MarketplaceNormalizedRecord[] | undefined;
}

export function createProcurementFixtureProvider(
  _options?: CreateFixtureProviderOptions
): MarketplaceProviderRegistration {
  return editionUnavailable();
}

export function createConsumptionFixtureProvider(
  _options?: CreateFixtureProviderOptions
): MarketplaceProviderRegistration {
  return editionUnavailable();
}

export function createCombinedFixtureProvider(_options?: {
  readonly providerKey?: string;
  readonly displayName?: string;
  readonly observedAt?: string;
  readonly procurementFaults?: MarketplaceFixtureFaultConfig;
  readonly consumptionFaults?: MarketplaceFixtureFaultConfig;
}): MarketplaceProviderRegistration {
  return editionUnavailable();
}
