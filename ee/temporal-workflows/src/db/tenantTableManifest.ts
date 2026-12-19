import {
  TENANT_TABLE_MANIFEST as SHARED_TENANT_TABLE_MANIFEST,
  type TenantTableEntry,
} from '@alga-psa/db/tenantTableManifest';

// Enterprise lifecycle consumers compose their additional tables with the shared
// manifest. Children precede their parents (pricing decisions -> assignments -> versions -> policies; reviews -> subject/account mappings/costs -> offers -> observations -> identities/sources -> connections).
export const TENANT_TABLE_MANIFEST: readonly TenantTableEntry[] = [
  { table: 'service_principals', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_decisions', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_policy_assignments', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_policy_versions', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_policies', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_mapping_reviews', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_subject_mappings', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_account_mappings', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_offer_costs', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_supplier_offers', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_observations', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_external_identities', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_sources', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_connections', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  ...SHARED_TENANT_TABLE_MANIFEST,
];
