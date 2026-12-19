# Marketplace and subscription core

## Engineering handoff

Baseline reviewed against origin/main at dc3c968b8b. Recheck the write paths and migrations on the implementation branch. Each proposed slice in the PRD owns the feature and test IDs tagged with its slice ID. The breakdown officer should check those boundaries against main and submit the formal proposal for captain review.

| Existing seam | Use in this plan |
| --- | --- |
| packages/billing/src/lib/catalog/productCatalogCore.ts, packages/inventory/src/lib/vendorProducts.ts | Canonical catalogue product identity and vendor-product upsert. The upsert key is tenant/vendor/service. A second commitment term from one vendor would collide if written as another such row. |
| packages/migration-connectors/src/csv/priceBook.ts, packages/billing/src/actions/priceBookActions.ts, packages/billing/src/actions/servicePriceRolloutActions.ts | Product matching, price-cell normalization, publication and contract impact. Route distributor buy-cost columns to offer ingestion. Publish eligible sell rates through the catalogue writer. |
| packages/billing/src/lib/billing/seatRevisions.ts, shared/billingClients/recurringUnitMidPeriodAdjustment.ts, packages/billing/src/lib/billing/reconcileContractChangeAdjustments.ts | Recurring unit revisions and draft settlement. Current adjustment identity is tied to a revision. Exercise two distinct change dates targeting the same next boundary. Extend the billing primitive if it collapses intervals or mutates a shared template. |
| packages/integrations/src/actions/integrationHealthActions.ts, ee/server/src/components/settings/integrations/EntraSyncHistoryPanel.tsx, ee/server/src/components/settings/integrations/EntraReconciliationQueue.tsx | Health, scope, sync history and review interaction precedents. Reuse authorization, job infrastructure and existing identity partitions. |
| packages/event-schemas/src/workflowEventCatalog.ts, ee/packages/workflows/src/models/eventCatalog.ts | Typed event schema and designer registration. Check current workflow delivery and scheduler contracts before implementing occurrence identity. |
| packages/client-portal/src/components/billing/InvoiceDetailsDialog.tsx, docs/billing/profitability-reporting.md | Read issued-invoice snapshots via existing permissions. Preserve internal cost attribution for later reporting. |

## Decisions and dependencies

The core and shared-directory client partition work can proceed independently. The consumption adapter that reads real directory data depends on both. The shared pool fixture supplies attributed identities via the same contract. No live vendor credentials are needed to accept the core. Integrations may register procurement, consumption or both under independent source identities.

The release gate is a draft and final invoice replay plus a real workflow run using synthetic sources. Validate with migrated PostgreSQL, Citus-compatible tenant keys, and existing application entry points. Make the adapter author guide and conformance runner part of the shipped core. During implementation record the real commands, fixture paths, migrations, design deviations and results below.

## Results

### Slice S1 — Marketplace Provider Registry & Tenant-Scoped Evidence Schema (F001–F004, T001)

- **Release posture:** Dark (additive EE schema, versioned provider contract, empty default registry, and inert CE stubs; no routes, menus, jobs, or UI).
- **Contract version:** `MARKETPLACE_PROVIDER_CONTRACT_VERSION = '1.0'` (`ee/server/src/lib/integrations/marketplace/contracts.ts`).
- **EE Migration:** `ee/server/migrations/20261218020000_create_marketplace_evidence_core.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, connection_id, ...)` PKs/FKs, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, no secret value columns).
  - Tables:
    1. `marketplace_connections` — PK `(tenant, connection_id)`, opaque `credential_secret_refs jsonb` (tenant-scoped secret ref keys only)
    2. `marketplace_sources` — PK `(tenant, connection_id, source_id)`, UNIQUE `(tenant, connection_id, account_scope, provider_namespace, reader_kind, stream_key)`
    3. `marketplace_external_identities` — PK `(tenant, connection_id, identity_id)`, UNIQUE `(tenant, connection_id, account_scope, provider_namespace, entity_family, external_id)` across all 5 PRD §2 families (`offer`, `subscription_term`, `pool`, `assignment`, `statement`)
    4. `marketplace_observations` — PK `(tenant, connection_id, observation_id)`, composite FKs to `marketplace_connections`, `marketplace_sources`, and `marketplace_external_identities`; `numeric(20, 6)` quantity/unit/total precision, nullable ISO-4217 `currency_code`, dual effective/observed time + `effective_date_basis` (`source_effective` | `first_observed`), term/renewal/cancellation dates, evidence ref/revision/fingerprint, `value_status`, and `completeness`.
  - Registered as `{ scope: 'tenant' }` in `packages/db/src/lib/tenantTableMetadata.ts` and `server/migrations/utils/tenantDb.cjs`, and in Enterprise tenant deletion lifecycle (`ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, and `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts`).
- **Implementation files:**
  - EE: `ee/server/src/lib/integrations/marketplace/{contracts.ts,registry.ts,evidenceRepository.ts,index.ts}`
  - CE inert stubs: `packages/ee/src/lib/integrations/marketplace/{contracts.ts,registry.ts,evidenceRepository.ts,index.ts}`
  - Unit & CE boundary tests: `server/src/test/unit/integrations/marketplaceProviderRegistry.test.ts`
  - T001 DB integration test: `server/src/test/integration/marketplaceEvidenceCore.integration.test.ts`
- **Notes for downstream slices (S2–S6):**
  - `marketplace_observations` intentionally carries non-unique lookup/dedupe indexes (`marketplace_observations_identity_time_idx`, `marketplace_observations_dedupe_idx`) rather than prematurely locking S2 into a single unique dedupe constraint; S2 can add a unique index once runner replay/superseding semantics are finalized.
  - Merged CE+EE integration test migration directories must live under `server/` (not `/tmp`) so historical migrations resolve `pg-boss` and relative helpers cleanly.
  - Local Seattle VM PostgreSQL listens on `127.0.0.1:5432` while `.env.localtest` defaults to `5472`; pass `TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 REQUIRE_DB=1` when running DB integration tests directly.
- **Verification results:**
  - `npx vitest run --root server src/test/unit/integrations/marketplaceProviderRegistry.test.ts ../packages/db/src/lib/tenantTableManifest.golden.test.ts ../packages/db/src/lib/tenantTableManifest.scope.test.ts --coverage.enabled=false` — **3 files / 21 tests passed**
  - `REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceEvidenceCore.integration.test.ts --coverage.enabled=false` — **1 file / 4 tests passed** (including populated-DB `down -> populate -> up -> down -> up`, zero-provider catalogue/billing checks, dual-reader zero-I/O discovery, colliding external IDs across 2 tenants × 5 families, SQLSTATE `23503` cross-tenant/cross-connection and `23505` duplicate rejections)
  - `npm run lint:migrations` — **0 violations, 0 undecided**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (10,166 files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against migrated CE+EE DB — **passed** (683 deletion-order tables, 1,262 FKs verified)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**
  - `npx tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target es2022 packages/ee/src/lib/integrations/marketplace/index.ts` — **passed**

### Slice S4 — Supplier Offers, Dated Costs, and Independent Catalog Mappings (F010–F012, T004)

- **Release posture:** Dark (additive EE schema, EE repositories/domain services, and inert CE stubs; no HTTP routes, UI changes, or modifications to `service_catalog`, `vendor_products`, or `product_inventory_settings`).
- **EE Migration:** `ee/server/migrations/20261218030000_create_marketplace_catalog_mapping.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, ...)` PKs/FKs, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, unmerged-safe `citusDistribution.cjs` resolution).
  - Tables:
    1. `marketplace_supplier_offers` — PK `(tenant, supplier_offer_id)`, UNIQUE `(tenant, offer_key)` and partial UNIQUE `(tenant, connection_id, external_identity_id) WHERE external_identity_id IS NOT NULL`; links multiple offers/term variants from one or more vendors to canonical `service_catalog` products (`item_kind = 'product'`) without colliding with `vendor_products (tenant, vendor_id, service_id)`, plus explicit `cost_authority_policy` (`provider_api` | `csv_import` | `statement` | `manual`).
    2. `marketplace_offer_costs` — PK `(tenant, cost_entry_id)`, UNIQUE `(tenant, supplier_offer_id, source_kind, content_fingerprint)` for idempotent replay while retaining competing sources (`csv_import` vs `provider_api`) side by side; `numeric(20, 6)` precision for `unit_cost`, `quantity`, `total_amount`, explicit ISO-4217 `currency_code` (`^[A-Z]{3}$`), explicit `unit`, `source_kind`, `finality` (`estimated` | `final`), `entry_kind` (`unit_cost` | `statement_charge`), half-open `[effective_start, effective_end)`, `effective_date_basis`, `observed_at`, optional statement period `[statement_period_start, statement_period_end)` and `obligation_key`, observation provenance, required manual attribution (`attributed_by`, `attribution_note`), and `superseded_by_cost_entry_id` chain.
    3. `marketplace_account_mappings` — PK `(tenant, account_mapping_id)`, UNIQUE `(tenant, connection_id, account_scope, provider_namespace)`; maps supplier accounts to `client` (`clients(tenant, client_id)`) or `shared_pool` with optional `vendors(tenant, vendor_id)` link.
    4. `marketplace_subject_mappings` — PK `(tenant, subject_mapping_id)`, UNIQUE `(tenant, connection_id, external_identity_id)`; maps `subscription_term` (to `service_id` and/or `supplier_offer_id`) and `pool` (to `service_id` with unit/term metadata, `supplier_offer_id IS NULL`) independently.
    5. `marketplace_mapping_reviews` — PK `(tenant, review_id)`, UNIQUE `(tenant, subject_kind, subject_key)`; retains `unmapped` and `ambiguous` offers/accounts/subscriptions/pools with candidate IDs, reason, retained evidence refs, operator resolution provenance, and replay counters.
  - Registered as `{ scope: 'tenant' }` in `packages/db/src/lib/tenantTableMetadata.ts` and `server/migrations/utils/tenantDb.cjs`, and in Enterprise tenant deletion lifecycle (`ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts` — 688 total tables).
- **Implementation files:**
  - EE: `ee/server/src/lib/integrations/marketplace/{catalogMappingContracts.ts,catalogMappingRepository.ts,index.ts}`
  - CE inert stubs: `packages/ee/src/lib/integrations/marketplace/{catalogMappingContracts.ts,catalogMappingRepository.ts,index.ts}`
  - Unit & CE boundary tests: `server/src/test/unit/integrations/marketplaceCatalogMapping.test.ts` (plus updated stub file list in `marketplaceProviderRegistry.test.ts`)
  - T004 DB integration test: `server/src/test/integration/marketplaceCatalogMapping.integration.test.ts` (plus slice-scoped EE migration filter in `marketplaceEvidenceCore.integration.test.ts` so isolated S1 rollback tests remain immune to later slices' FKs)
- **Notes for downstream slices (S5–S8):**
  - `marketplace_subject_mappings` separates `subscription_term` and `pool` cleanly so S5 can bind multiple procurement subscriptions to one consumption pool without double-counting pool assignments.
  - `marketplace_offer_costs` preserves exact `numeric(20, 6)` strings and exposes `resolveEffectiveOfferCost`, `resolveEffectiveCostsForProduct`, and `summarizeObligationCosts` (with lossless BigInt-scaled currency-separated totals) for S6/S7 pricing policies and S13 profitability reads without blending currencies or double-counting covered estimates.
  - Isolated per-slice migration roundtrip integration tests should filter merged `ee/server/migrations` to entries `<= MIGRATION_FILENAME` so later slices' composite FKs do not block earlier slices' `down -> up` tests.
- **Verification results:**
  - `npx vitest run --root server src/test/unit/integrations/marketplaceProviderRegistry.test.ts src/test/unit/integrations/marketplaceCatalogMapping.test.ts ../packages/db/src/lib/tenantTableManifest.golden.test.ts ../packages/db/src/lib/tenantTableManifest.scope.test.ts --coverage.enabled=false` — **4 files / 28 tests passed**
  - `TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npx vitest run --root ee/temporal-workflows src/db/__tests__/tenantTableManifest.test.ts --coverage.enabled=false` — **1 file / 13 tests passed**
  - `REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceEvidenceCore.integration.test.ts src/test/integration/marketplaceCatalogMapping.integration.test.ts --coverage.enabled=false` — **2 files / 11 tests passed** (S1: 5 tests, S4/T004: 6 tests including populated-DB roundtrip, unmerged EE runner check, multi-vendor/multi-term mapping, legacy `vendor_products` preservation, dual-source authority policy, estimated vs final statements, manual attributed cost, independent account/subscription/pool mapping, unmapped/ambiguous review + idempotent replay, and SQLSTATE `23503`/`23505` isolation)
  - `npm run lint:migrations` — **0 violations, 0 undecided (1 file scanned)**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (10,183 files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against migrated CE+EE DB — **passed** (688 deletion-order tables, 1,287 FKs verified)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**
  - `npx tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target es2022 packages/ee/src/lib/integrations/marketplace/index.ts` — **passed**

### Slice S6 — Markup & Target Margin Pricing Policies, Scoped Assignments, Timing, and Decision Provenance (F015, F016, F018, T006)

- **Release posture:** Dark (additive EE schema, pure decimal/BigInt pricing engine, tenant-scoped repositories/evaluation services, and inert CE stubs; no routes, server actions, UI, background jobs, or writes to `service_prices`, `catalog_price_books`, `contract_lines`, or `contract_line_unit_pricing_revisions`).
- **EE Migration:** `ee/server/migrations/20261218040000_create_marketplace_pricing_policies.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, ...)` PKs/FKs, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, unmerged-safe `citusDistribution.cjs` resolution).
  - Tables:
    1. `marketplace_pricing_policies` — PK `(tenant, policy_id)`, UNIQUE `(tenant, policy_key)`; reusable named policy definitions per tenant (`active` | `archived`).
    2. `marketplace_pricing_policy_versions` — PK `(tenant, policy_version_id)`, UNIQUE `(tenant, policy_id, version_number)`; append-only immutable effective-dated versions (`markup`, `target_margin`, `fixed_rate`, `catalog_price`), exact `numeric(20, 6)` `rate_decimal` (markup `>= 0`; target margin `>= 0 AND < 1`), `fixed_unit_price` + `fixed_unit_rate_minor_units`, explicit ISO-4217 `currency_code`, optional `unit_of_measure` and `cost_authority_policy`, `repricing_timing` (`next_service_period_boundary` | `renewal_only`), `auto_apply` metadata for S7, half-open `[effective_start, effective_end)`.
    3. `marketplace_pricing_policy_assignments` — PK `(tenant, assignment_id)`, partial unique indexes preventing ambiguous active bindings at the same `(scope, effective_start)`; supports `product` (`service_catalog(tenant, service_id)`) and client-scoped `contract_item` (`client_contracts(tenant, client_contract_id)`, `contract_lines(tenant, contract_line_id)`, `service_catalog(tenant, service_id)`, optional `contract_line_service_configuration(tenant, config_id)`), explicit `supplier_offer_id` cost basis selection, optional `cost_authority_policy` and `repricing_timing_override`, and assignment-level `fixed_rate` override mode.
    4. `marketplace_pricing_decisions` — PK `(tenant, decision_id)`, UNIQUE `(tenant, decision_fingerprint)`; durable idempotent evaluation provenance storing `scope_kind`, target IDs, `assignment_id`, `policy_id`, `policy_version_id`, `policy_version_number`, `precedence_source` (`contract_item_fixed` | `contract_item_override` | `product_policy` | `catalog_default`), `pricing_mode`, `rate_decimal`, `repricing_timing`, `resolved_effective_date date` (aligned with `service_prices.effective_date` and `contract_line_unit_pricing_revisions.effective_period_start`), `evaluation_as_of`, S4 cost provenance (`supplier_offer_id`, `cost_entry_id`, `cost_source_kind`, `cost_finality`, `cost_evidence_ref`, `cost_content_fingerprint`, `cost_effective_start`, `cost_observed_at`, `unit_cost`), `unit_of_measure`, `currency_code`, exact `computed_unit_price numeric(20, 6)`, rounded `sell_unit_rate_minor_units bigint`, `currency_fraction_digits`, and `decision_payload jsonb`.
  - Registered as `{ scope: 'tenant' }` in `packages/db/src/lib/tenantTableMetadata.ts` and `server/migrations/utils/tenantDb.cjs`, and in Enterprise tenant deletion lifecycle (`ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, and `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts` — 692 total tables).
- **Implementation files:**
  - EE: `ee/server/src/lib/integrations/marketplace/{pricingPolicyContracts.ts,pricingPolicyRepository.ts,index.ts}`
  - CE inert stubs: `packages/ee/src/lib/integrations/marketplace/{pricingPolicyContracts.ts,pricingPolicyRepository.ts,index.ts}`
  - Unit & CE boundary tests: `server/src/test/unit/integrations/marketplacePricingPolicy.test.ts` (plus updated stub file list in `marketplaceProviderRegistry.test.ts`)
  - T006 DB integration test: `server/src/test/integration/marketplacePricingPolicy.integration.test.ts`
- **Notes for downstream slices (S7–S8):**
  - `marketplace_pricing_decisions.resolved_effective_date` uses PostgreSQL `date` (`YYYY-MM-DD`) so S7 can publish directly to `service_prices.effective_date` (product scope) and `contract_line_unit_pricing_revisions.effective_period_start` (contract-item scope) without date conversion ambiguity.
  - Exact BigInt rational arithmetic (`computeSellPricePure`) computes `sellUnitRateMinorUnits` directly from the unrounded rational (`C * (1 + r)` or `C / (1 - r)`) using `@alga-psa/core`'s `currencyFractionDigits(currencyCode)` with half-up rounding, avoiding intermediate float/decimal double-rounding while retaining `computed_unit_price numeric(20, 6)` and `unit_cost numeric(20, 6)`.
  - `marketplace_pricing_policy_versions` is strictly append-only (never mutated); effective versions resolve by covering `[effective_start, effective_end)` ordered by `effective_start DESC, version_number DESC`, preserving immutable historical decision provenance.
  - `decision_fingerprint` intentionally excludes `evaluation_as_of` so re-evaluating an identical cost observation + policy version + resolved effective date at a later instant returns the original persisted decision (`reusedExisting: true`) with zero duplicate rows.
  - Fixed-rate overrides (`contract_item_fixed` or `pricing_mode = 'fixed_rate'`) intentionally omit wholesale cost provenance and exclude wholesale cost from `decision_fingerprint` so agreed rates stay fixed and idempotent across wholesale cost changes.
- **Verification results:**
  - `npx vitest run --root server src/test/unit/integrations/marketplaceProviderRegistry.test.ts src/test/unit/integrations/marketplaceCatalogMapping.test.ts src/test/unit/integrations/marketplacePricingPolicy.test.ts ../packages/db/src/lib/tenantTableManifest.golden.test.ts ../packages/db/src/lib/tenantTableManifest.scope.test.ts --coverage.enabled=false` — **5 files / 39 tests passed**
  - `TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npx vitest run --root ee/temporal-workflows src/db/__tests__/tenantTableManifest.test.ts --coverage.enabled=false` — **1 file / 13 tests passed**
  - `REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceEvidenceCore.integration.test.ts src/test/integration/marketplaceCatalogMapping.integration.test.ts src/test/integration/marketplacePricingPolicy.integration.test.ts --coverage.enabled=false` — **3 files / 18 tests passed** (S1: 5 tests, S4/T004: 6 tests, S6/T006: 7 tests including unmapped/ambiguous offer rejection, multi-unit cost filtering & `unit_mismatch` diagnostics, and transactional atomicity rollback checks)
  - `npm run lint:migrations` / `node scripts/ci/migration-lint.mjs --files ee/server/migrations/20261218040000_create_marketplace_pricing_policies.cjs` — **0 violations, 0 undecided (1 file scanned)**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (11,854 files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against freshly migrated CE+EE DB — **passed** (692 deletion-order tables, 1,307 FKs verified)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**
  - `npx tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target es2022 packages/ee/src/lib/integrations/marketplace/index.ts` — **passed**
