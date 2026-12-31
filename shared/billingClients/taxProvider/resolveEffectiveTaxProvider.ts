import { isFeatureFlagEnabled } from '@alga-psa/core/features';
import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import { TAX_PROVIDER_FEATURE_FLAG } from './featureFlag';

export interface EffectiveTaxProvider {
  /**
   * The chosen provider, or null for none. This is what the settings say, not
   * whether this build has it: `getTaxProvider` reports that.
   */
  providerId: string | null;
  /** Which setting decided. `none` also covers the feature being off. */
  source: 'client_override' | 'tenant_default' | 'none';
}

const NONE = 'none';

/**
 * The tax provider for a client's new invoices: the client's override (where
 * `'none'` is an explicit choice and NULL inherits), else the tenant default,
 * else none. Always none while the feature flag is off.
 *
 * Lives outside `'use server'` action modules so internal callers do not expose
 * an unauthenticated/unchecked server action entry point.
 */
export async function resolveEffectiveTaxProvider(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<EffectiveTaxProvider> {
  if (!(await isFeatureFlagEnabled(TAX_PROVIDER_FEATURE_FLAG, { tenantId: tenant }))) {
    return { providerId: null, source: 'none' };
  }

  const db = tenantDb(knex, tenant);

  // client_tax_settings has a row per billing profile. The client's choice is
  // the default profile's row, as in ClientTaxSettings.get.
  const defaultProfile = await db.table('client_billing_profiles')
    .where({ client_id: clientId, is_default: true })
    .select('billing_profile_id')
    .first();
  const clientSettings = defaultProfile
    ? await db.table('client_tax_settings')
      .where({ client_id: clientId, billing_profile_id: defaultProfile.billing_profile_id })
      .select('tax_provider_override')
      .first()
    : undefined;

  const override: string | null = clientSettings?.tax_provider_override || null;
  if (override) {
    return { providerId: override === NONE ? null : override, source: 'client_override' };
  }

  const tenantSettings = await db.table('tenant_settings')
    .select('default_tax_provider')
    .first();

  const fallback: string | null = tenantSettings?.default_tax_provider || null;
  return fallback && fallback !== NONE
    ? { providerId: fallback, source: 'tenant_default' }
    : { providerId: null, source: 'none' };
}

/**
 * The `invoices.tax_provider` value for a draft about to be created, as a
 * fragment to spread into the insert. Empty when there is no provider, so the
 * insert is exactly what it was, and when the invoice delegates tax to the
 * accounting package, so two systems never own one invoice's tax. Resolve it
 * before opening the transaction where the caller can: it reads a feature flag.
 */
export async function resolveTaxProviderStamp(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
  taxSource?: string | null,
): Promise<{ tax_provider?: string }> {
  if (taxSource && taxSource !== 'internal') return {};
  const { providerId } = await resolveEffectiveTaxProvider(knex, tenant, clientId);
  return providerId ? { tax_provider: providerId } : {};
}
