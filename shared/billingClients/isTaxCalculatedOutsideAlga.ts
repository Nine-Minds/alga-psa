import type { Knex } from 'knex';
import { resolveTaxProviderStamp } from './taxProvider/resolveEffectiveTaxProvider';
import { getEffectiveTaxSourceForClient } from './taxSettings';

/**
 * Whether a client's new invoices take their tax from an accounting system or a
 * tax provider, as generation decides it. Such a client needs no Alga rate, so
 * no missing or unusable Alga rate may refuse them.
 */
export async function isTaxCalculatedOutsideAlga(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<boolean> {
  const { taxSource } = await getEffectiveTaxSourceForClient(knexOrTrx, tenant, clientId);
  if (taxSource === 'external') return true;
  // External tax takes priority, so any other source is stamped as internal.
  return Boolean((await resolveTaxProviderStamp(knexOrTrx, tenant, clientId, 'internal')).tax_provider);
}
