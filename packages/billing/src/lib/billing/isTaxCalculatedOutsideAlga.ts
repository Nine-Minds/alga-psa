import type { Knex } from 'knex';
import { resolveTaxProviderStamp } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import { resolveEffectiveTaxSourceForClientInternal } from './resolveEffectiveTaxSource';

/**
 * Whether a client's new invoices take their tax from an accounting system or a
 * tax provider, as generation decides it. Such a client needs no Alga rate.
 */
export async function isTaxCalculatedOutsideAlga(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<boolean> {
  const { taxSource } = await resolveEffectiveTaxSourceForClientInternal(knex, tenant, clientId);
  if (taxSource === 'external') return true;
  // External tax takes priority, so any other source is stamped as internal.
  return Boolean((await resolveTaxProviderStamp(knex, tenant, clientId, 'internal')).tax_provider);
}
