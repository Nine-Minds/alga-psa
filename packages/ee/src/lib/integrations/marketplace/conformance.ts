/**
 * Community Edition inert stub for the marketplace reader conformance suite.
 * Refuses execution with `edition_unavailable`. Imports nothing from `ee/`.
 */
import type { Knex } from 'knex';
import {
  MarketplaceProviderRegistryError,
  type MarketplaceProviderRegistration,
  type MarketplaceReaderKind,
} from './contracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace reader conformance suite is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export interface MarketplaceConformanceCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly details: string;
}

export interface MarketplaceConformanceReport {
  readonly passed: boolean;
  readonly providerKey: string;
  readonly readerKinds: readonly MarketplaceReaderKind[];
  readonly checks: readonly MarketplaceConformanceCheckResult[];
}

export interface RunMarketplaceConformanceOptions {
  readonly conn: Knex;
  readonly tenantA: string;
  readonly tenantB: string;
  readonly provider: MarketplaceProviderRegistration;
  readonly accountScope?: string;
  readonly providerNamespace?: string;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly syntheticSecretValues?: Readonly<Record<string, string>>;
  readonly throwOnFailure?: boolean;
}

export function assertZeroIoCapabilityDiscovery(
  _provider: MarketplaceProviderRegistration
): MarketplaceConformanceCheckResult {
  return editionUnavailable();
}

export async function runMarketplaceReaderConformance(
  _options: RunMarketplaceConformanceOptions
): Promise<MarketplaceConformanceReport> {
  return editionUnavailable();
}

export interface RunMarketplaceCoverageTemporalConformanceOptions {
  readonly conn: Knex;
  readonly tenant: string;
  readonly provider: MarketplaceProviderRegistration;
  readonly accountScopeAlpha?: string;
  readonly accountScopeBeta?: string;
  readonly providerNamespace?: string;
  readonly pageSize?: number;
  readonly syntheticSecretValues?: Readonly<Record<string, string>>;
  readonly throwOnFailure?: boolean;
}

export async function runMarketplaceCoverageTemporalConformance(
  _options: RunMarketplaceCoverageTemporalConformanceOptions
): Promise<MarketplaceConformanceReport> {
  return editionUnavailable();
}
