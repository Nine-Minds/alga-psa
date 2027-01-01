import {
  TENANT_TABLE_MANIFEST as SHARED_TENANT_TABLE_MANIFEST,
  type TenantTableEntry,
} from '@alga-psa/db/tenantTableManifest';

// Enterprise lifecycle consumers compose their additional tables with the shared
// manifest. Children precede their parents (workflow occurrences ->
// reconciliation issue history -> reconciliation issues -> contract item
// bindings; pricing review issues / publications -> pricing decisions ->
// assignments -> versions -> policies; pool shares/funding links; snapshot
// cycle seen / scope coverage / row rejections -> staged pages -> runs /
// checkpoints; reviews -> subject/account mappings/costs -> offers ->
// observations -> identities/sources -> connections).
export const TENANT_TABLE_MANIFEST: readonly TenantTableEntry[] = [
  { table: 'service_principals', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_invoice_evidence_snapshot_segments', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_invoice_evidence_snapshots', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_quantity_applications', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_workflow_occurrences', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_renewal_window_rules', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_reconciliation_issue_history', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_reconciliation_issues', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_contract_item_bindings', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_review_issues', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_publications', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_decisions', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_policy_assignments', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_policy_versions', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pricing_policies', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pool_allocation_shares', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_pool_funding_links', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_snapshot_cycle_seen', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_scope_coverage', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_ingestion_row_rejections', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_ingestion_staged_pages', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_ingestion_runs', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_stream_checkpoints', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_mapping_reviews', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_subject_mappings', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_account_mappings', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_offer_costs', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_supplier_offers', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_observations', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_external_identities', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_sources', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'marketplace_connections', deletion: 'ordered', scope: { scope: 'tenant' }, citus: 'distributed' },
  { table: 'algapay_accounting_reconciliations', deletion: 'ordered', citus: 'distributed' },
  { table: 'algapay_accounting_steps', deletion: 'ordered', citus: 'distributed' },
  { table: 'algapay_accounting_evidence', deletion: 'ordered', citus: 'distributed' },
  ...SHARED_TENANT_TABLE_MANIFEST,
];
