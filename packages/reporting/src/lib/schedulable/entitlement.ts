/**
 * The tenant's product and tier, as the access rule needs them.
 *
 * Resolved here rather than taken from the session so a headless runtime (the
 * send handler, which has no session at all) answers the question the same way
 * the screen does. The tier comes from `@alga-psa/licensing` through a dynamic
 * import: reporting must not take a static dependency on the licensing graph,
 * and a caller that already knows the tier can pass it instead.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { resolveProductCode, type TenantTier } from '@alga-psa/types';
import type { TenantEntitlement } from './reportAccess';

export interface ResolveEntitlementOptions {
  /** Injectable for tests and for callers that resolved the tier already. */
  resolveTier?: (tenantId: string) => Promise<TenantTier>;
}

export async function resolveTenantEntitlement(
  knex: Knex | Knex.Transaction,
  tenant: string,
  options: ResolveEntitlementOptions = {},
): Promise<TenantEntitlement> {
  const row = await tenantDb(knex, tenant).table('tenants').first('product_code');
  const resolveTier = options.resolveTier ?? (await import('@alga-psa/licensing')).resolveTenantTier;
  return {
    productCode: resolveProductCode(row?.product_code ?? null).productCode,
    tier: await resolveTier(tenant),
  };
}
