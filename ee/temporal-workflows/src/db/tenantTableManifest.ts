import {
  TENANT_TABLE_MANIFEST as SHARED_TENANT_TABLE_MANIFEST,
  type TenantTableEntry,
} from '@alga-psa/db/tenantTableManifest';

// Enterprise lifecycle consumers compose their additional tables with the shared
// manifest. Children precede their parents (row rejections -> staged pages -> runs /
// checkpoints / observations -> identities/sources -> connections).
export const TENANT_TABLE_MANIFEST: readonly TenantTableEntry[] = [
  { table: 'service_principals', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_ingestion_row_rejections', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_ingestion_staged_pages', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_ingestion_runs', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_stream_checkpoints', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_observations', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_external_identities', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_sources', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_connections', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  ...SHARED_TENANT_TABLE_MANIFEST,
];
