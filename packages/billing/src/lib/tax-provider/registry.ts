/**
 * The one place a provider id (from a setting, an invoice or a queued
 * operation) becomes a provider. It is therefore also where "this build does
 * not have that provider" is reported, as distinct from "none chosen".
 */
import { loadEnterpriseTaxProviders } from '../../services/enterpriseTaxProviderBridge';
import { TaxProviderError } from './errors';
import type { TaxProvider, TaxProviderDefinition } from './types';

// On globalThis because a bundler may load this module more than once.
const REGISTRY_KEY = Symbol.for('alga.billing.taxProviderRegistry');

function registry(): Map<string, TaxProviderDefinition> {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Map<string, TaxProviderDefinition> };
  return (holder[REGISTRY_KEY] ??= new Map());
}

/** Adds or replaces a provider, and returns a function that removes it. */
export function registerTaxProvider(definition: TaxProviderDefinition): () => void {
  if (!definition.id || definition.id === 'none') {
    throw new Error(`Invalid tax provider id: "${definition.id}"`);
  }
  registry().set(definition.id, definition);
  return () => {
    if (registry().get(definition.id) === definition) registry().delete(definition.id);
  };
}

export async function findTaxProviderDefinition(providerId: string): Promise<TaxProviderDefinition | null> {
  return registry().get(providerId)
    ?? (await loadEnterpriseTaxProviders()).find((definition) => definition.id === providerId)
    ?? null;
}

/**
 * The tenant's instance of a provider. Fails as `provider_unavailable` when this
 * build does not have it, so no caller can fall back to another tax calculation.
 */
export async function getTaxProvider(providerId: string, tenant: string): Promise<TaxProvider> {
  if (!tenant) throw new Error('getTaxProvider requires a tenant id');
  const definition = await findTaxProviderDefinition(providerId);
  if (!definition) {
    throw new TaxProviderError(`Tax provider "${providerId}" is not available in this installation.`, {
      reason: 'provider_unavailable',
    });
  }
  return definition.forTenant(tenant);
}
