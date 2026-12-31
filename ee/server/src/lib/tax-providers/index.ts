/**
 * The Enterprise tax providers, loaded by packages/billing through
 * enterpriseTaxProviderBridge.
 */
import type { TaxProviderDefinition } from '@alga-psa/billing/lib/tax-provider/types';
import { avalaraTaxProvider } from '@alga-psa/ee-avalara/lib/taxProvider/index';

export const enterpriseTaxProviders: readonly TaxProviderDefinition[] = [avalaraTaxProvider];
