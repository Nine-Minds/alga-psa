'use server'

import { withAuth } from '@alga-psa/auth';
import { getAllCountries, getTenantDefaultCountry, type ICountry } from './countryActions';
import { listContactPhoneTypeSuggestions } from './contact-actions/contactActions';

export interface QuickAddContactBootstrap {
  countries: ICountry[];
  phoneTypeSuggestions: string[];
  tenantDefaultCountry: ICountry | null;
  /** Parts that failed to load; the caller falls back to its own per-part fetch for these. */
  failed: Array<'countries' | 'phoneTypeSuggestions' | 'tenantDefaultCountry'>;
}

/**
 * One round trip for the data the Add contact dialog needs on open. Each part
 * reuses the action that owns it (so permission semantics are unchanged) and a
 * failed part yields an empty value plus a marker in `failed`.
 */
export const getQuickAddContactBootstrap = withAuth(async (): Promise<QuickAddContactBootstrap> => {
  const failed: QuickAddContactBootstrap['failed'] = [];
  const guard = async <T,>(name: QuickAddContactBootstrap['failed'][number], run: () => Promise<T>, empty: T): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      console.error(`Quick add contact bootstrap: ${name} failed`, error);
      failed.push(name);
      return empty;
    }
  };

  const [countries, phoneTypeSuggestions, tenantDefaultCountry] = await Promise.all([
    guard('countries', () => getAllCountries(), [] as ICountry[]),
    guard('phoneTypeSuggestions', () => listContactPhoneTypeSuggestions(), [] as string[]),
    guard('tenantDefaultCountry', () => getTenantDefaultCountry(), null as ICountry | null),
  ]);

  return { countries, phoneTypeSuggestions, tenantDefaultCountry, failed };
});
