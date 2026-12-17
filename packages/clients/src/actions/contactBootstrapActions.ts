'use server'

import { withAuth } from '@alga-psa/auth';
import type { ITag } from '@alga-psa/types';
import { getAllTags } from '@alga-psa/tags/actions/tagActions';
import { isTagActionError } from '@alga-psa/tags/actions/tagActionErrors';
import { getAllCountries, getTenantDefaultCountry, type ICountry } from './countryActions';
import { listContactPhoneTypeSuggestions } from './contact-actions/contactActions';
import { getContactFormContext, type ContactFormContext } from './contactFormContextActions';

export type QuickAddContactBootstrapPart =
  | 'countries'
  | 'phoneTypeSuggestions'
  | 'tenantDefaultCountry'
  | 'tags'
  | 'formContext';

export interface QuickAddContactBootstrap {
  countries: ICountry[];
  phoneTypeSuggestions: string[];
  tenantDefaultCountry: ICountry | null;
  tags: ITag[];
  formContext: ContactFormContext | null;
  /** Parts that failed to load; the caller falls back to its own per-part fetch for these. */
  failed: QuickAddContactBootstrapPart[];
}

/**
 * One round trip for the data the Add contact dialog needs on open. Each part
 * reuses the action that owns it (so permission semantics are unchanged) and a
 * failed part yields an empty value plus a marker in `failed`.
 */
export const getQuickAddContactBootstrap = withAuth(async (): Promise<QuickAddContactBootstrap> => {
  const failed: QuickAddContactBootstrapPart[] = [];
  const guard = async <T,>(name: QuickAddContactBootstrapPart, run: () => Promise<T>, empty: T): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      console.error(`Quick add contact bootstrap: ${name} failed`, error);
      failed.push(name);
      return empty;
    }
  };

  const [countries, phoneTypeSuggestions, tenantDefaultCountry, tags, formContext] = await Promise.all([
    guard('countries', () => getAllCountries(), [] as ICountry[]),
    guard('phoneTypeSuggestions', () => listContactPhoneTypeSuggestions(), [] as string[]),
    guard('tenantDefaultCountry', () => getTenantDefaultCountry(), null as ICountry | null),
    guard('tags', async () => {
      const result: unknown = await getAllTags();
      if (isTagActionError(result)) {
        const err = result as { permissionError?: string; message?: string };
        throw new Error(err.permissionError ?? err.message ?? 'Failed to load tags');
      }
      return Array.isArray(result) ? (result as ITag[]) : [];
    }, [] as ITag[]),
    guard('formContext', () => getContactFormContext(), null as ContactFormContext | null),
  ]);

  return { countries, phoneTypeSuggestions, tenantDefaultCountry, tags, formContext, failed };
});
