/**
 * Community Edition inert stub for marketplace fingerprinting utilities.
 * Imports nothing from `ee/`.
 */
import {
  MarketplaceProviderRegistryError,
  type MarketplaceNormalizedRecord,
} from './contracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace ingestion runtime is only available in Alga PSA Enterprise Edition.';

function editionUnavailable(): never {
  throw new MarketplaceProviderRegistryError(
    'edition_unavailable',
    EDITION_ERROR_MESSAGE
  );
}

export type MarketplaceFingerprintInput = Omit<
  MarketplaceNormalizedRecord,
  'contentFingerprint' | 'observedAt'
> & {
  readonly contentFingerprint?: string;
  readonly observedAt?: string;
};

export function normalizeExactDecimal(
  _value: string | null | undefined,
  _options?: { allowNegative?: boolean; requireInteger?: boolean }
): string | null {
  return editionUnavailable();
}

export function canonicalJsonStringify(_value: unknown): string {
  return editionUnavailable();
}

export function computeMarketplaceContentFingerprint(
  _record: MarketplaceFingerprintInput
): string {
  return editionUnavailable();
}

export function scrubMarketplaceSecrets(
  _text: string,
  _secretValues: Iterable<string>
): string {
  return editionUnavailable();
}

export function scrubMarketplaceRecord(
  _value: unknown,
  _secretValues: Iterable<string>
): unknown {
  return editionUnavailable();
}
