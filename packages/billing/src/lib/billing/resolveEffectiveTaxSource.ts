import { tenantDb } from '@alga-psa/db';
import type { TaxSource } from '@alga-psa/types';
import type { Knex } from 'knex';

/**
 * Client-specific tax source resolution result.
 * Note: The accounting adapter is determined automatically based on which system
 * the invoice is exported to (from tenant_external_entity_mappings), not configured here.
 */
export interface ClientTaxSourceInfo {
  taxSource: TaxSource;
  isOverride: boolean;
}

/**
 * Internal helper to read a client's effective tax source on an existing
 * tenant-scoped connection/transaction once the caller has already authorized
 * the parent billing or invoice operation.
 *
 * Lives outside `'use server'` action modules so internal callers do not expose
 * an unauthenticated/unchecked server action entry point.
 */
export async function resolveEffectiveTaxSourceForClientInternal(
  knex: Knex | Knex.Transaction,
  tenant: string | null | undefined,
  clientId: string,
): Promise<ClientTaxSourceInfo> {
  if (!tenant) {
    return {
      taxSource: 'internal',
      isOverride: false,
    };
  }

  const db = tenantDb(knex, tenant);

  const clientSettings = await db.table('client_tax_settings')
    .where({ client_id: clientId })
    .select('tax_source_override')
    .first();

  if (clientSettings?.tax_source_override) {
    return {
      taxSource: clientSettings.tax_source_override as TaxSource,
      isOverride: true,
    };
  }

  const tenantSettings = await db.table('tenant_settings')
    .select('default_tax_source', 'allow_external_tax_override')
    .first();

  return {
    taxSource: (tenantSettings?.default_tax_source as TaxSource) || 'internal',
    isOverride: false,
  };
}
