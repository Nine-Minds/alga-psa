/**
 * The single CE-safe door from packages/billing to the Enterprise tax providers.
 *
 * A Community build supplies none and never imports the module. In an
 * Enterprise build a failed import rejects: swallowing it would make a
 * configured provider look like no provider.
 *
 * Not a 'use server' module: its exports are plain helpers, not server actions.
 */
import type { TaxProviderDefinition } from '../lib/tax-provider/types';

function isEnterpriseBuild(): boolean {
  return (
    process.env.EDITION === 'ee' ||
    process.env.EDITION === 'enterprise' ||
    process.env.NEXT_PUBLIC_EDITION === 'enterprise'
  );
}

/** The one guarded dynamic import. */
function importEnterpriseTaxProviders(): Promise<{ enterpriseTaxProviders?: readonly TaxProviderDefinition[] }> {
  return import('@enterprise/lib/tax-providers') as Promise<{
    enterpriseTaxProviders?: readonly TaxProviderDefinition[];
  }>;
}

export async function loadEnterpriseTaxProviders(): Promise<readonly TaxProviderDefinition[]> {
  if (!isEnterpriseBuild()) return [];
  return (await importEnterpriseTaxProviders()).enterpriseTaxProviders ?? [];
}
