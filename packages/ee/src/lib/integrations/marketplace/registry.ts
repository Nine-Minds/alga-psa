/**
 * Community Edition inert stub for the marketplace provider registry.
 *
 * Exposes zero providers on discovery and refuses provider registration
 * immediately with an edition error. Imports nothing from `ee/`.
 */
import {
  MarketplaceProviderRegistryError,
  type MarketplaceProviderCapabilities,
  type MarketplaceProviderRegistration,
  type MarketplaceProviderRegistry,
  type MarketplaceReader,
  type MarketplaceReaderKind,
} from './contracts';

const EDITION_ERROR_MESSAGE =
  'Marketplace provider registration is only available in Alga PSA Enterprise Edition.';

const EMPTY_LIST: readonly [] = Object.freeze([]);

export function createMarketplaceProviderRegistry(): MarketplaceProviderRegistry {
  return {
    register(_provider: MarketplaceProviderRegistration): void {
      throw new MarketplaceProviderRegistryError(
        'edition_unavailable',
        EDITION_ERROR_MESSAGE
      );
    },
    getProvider(_providerKey: string): MarketplaceProviderRegistration | undefined {
      return undefined;
    },
    getReader(
      _providerKey: string,
      _readerKind: MarketplaceReaderKind
    ): MarketplaceReader | undefined {
      return undefined;
    },
    listProviders(): readonly MarketplaceProviderRegistration[] {
      return EMPTY_LIST;
    },
    discoverCapabilities(
      _providerKey?: string
    ): readonly MarketplaceProviderCapabilities[] {
      return EMPTY_LIST;
    },
  };
}

export const defaultMarketplaceProviderRegistry: MarketplaceProviderRegistry =
  createMarketplaceProviderRegistry();

export function registerMarketplaceProvider(
  provider: MarketplaceProviderRegistration
): void {
  defaultMarketplaceProviderRegistry.register(provider);
}

export function getMarketplaceProvider(
  providerKey: string
): MarketplaceProviderRegistration | undefined {
  return defaultMarketplaceProviderRegistry.getProvider(providerKey);
}

export function getMarketplaceReader(
  providerKey: string,
  readerKind: MarketplaceReaderKind
): MarketplaceReader | undefined {
  return defaultMarketplaceProviderRegistry.getReader(providerKey, readerKind);
}

export function listMarketplaceProviders(): readonly MarketplaceProviderRegistration[] {
  return defaultMarketplaceProviderRegistry.listProviders();
}

export function discoverMarketplaceCapabilities(
  providerKey?: string
): readonly MarketplaceProviderCapabilities[] {
  return defaultMarketplaceProviderRegistry.discoverCapabilities(providerKey);
}
