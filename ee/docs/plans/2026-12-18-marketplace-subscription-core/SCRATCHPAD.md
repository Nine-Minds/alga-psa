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

### Slice S2 — Reader Runner, Atomic Checkpoints, and Fixture Readers (F005, F006, F009, T002)

- **Release posture:** Dark (no UI, routes, menus, or automatic recurring schedules; runs only when explicitly invoked for an active configured connection & source; `defaultMarketplaceProviderRegistry` remains empty with zero registered providers).
- **EE Migration:** `ee/server/migrations/20261218030000_create_marketplace_ingestion_runtime.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, connection_id, ...)` PKs/FKs, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, no raw credential value columns, clean `down()`):
  - Tables:
    1. `marketplace_stream_checkpoints` — PK `(tenant, connection_id, source_id)`, CAS `checkpoint_version`, single-writer lease (`active_run_id`, `lease_owner`, `lease_acquired_at`, `lease_heartbeat_at`, `lease_expires_at`), last committed cursor/completeness/feed_mode/coverage.
    2. `marketplace_ingestion_runs` — PK `(tenant, connection_id, run_id)`, nullable `job_id`, status lifecycle (`running`, `completed`, `failed_retryable`, `failed_auth`, `failed_validation`, `failed_conflict`, `interrupted`), starting/committed checkpoints, counters, scrubbed `failure_code`/`failure_message`, `superseded_by_run_id`.
    3. `marketplace_ingestion_staged_pages` — PK `(tenant, connection_id, staged_page_id)`, UNIQUE `(tenant, connection_id, run_id, page_sequence)`, staging lifecycle (`staged` → `committed` / `aborted`).
    4. `marketplace_ingestion_row_rejections` — PK `(tenant, connection_id, rejection_id)`, durable per-row rejections linked to run/staged page without losing valid sibling rows.
  - Structural observation deduplication on `marketplace_observations` (with Citus coordinator local-heap truncation guard before concurrent index creation):
    - `marketplace_observations_dedupe_revision_ux` — `UNIQUE INDEX CONCURRENTLY` on `(tenant, connection_id, source_id, identity_id, measure, source_revision) WHERE source_revision IS NOT NULL`.
    - `marketplace_observations_dedupe_fingerprint_ux` — `UNIQUE INDEX CONCURRENTLY` on `(tenant, connection_id, source_id, identity_id, measure, content_fingerprint) WHERE source_revision IS NULL`.
  - Registered as `{ scope: 'tenant' }` in `packages/db/src/lib/tenantTableMetadata.ts`, `server/migrations/utils/tenantDb.cjs`, `ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, and `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts` (692 total deletion-order tables after merging S4).
- **Implementation files:**
  - EE runtime, fixtures & conformance: `ee/server/src/lib/integrations/marketplace/{evidenceRepository.ts,fingerprint.ts,runner.ts,fixtures.ts,conformance.ts,index.ts}`
  - CE inert stubs (`edition_unavailable`, importing nothing from `ee/`): `packages/ee/src/lib/integrations/marketplace/{evidenceRepository.ts,fingerprint.ts,runner.ts,fixtures.ts,conformance.ts,index.ts}`
  - Dark EE-only job handler wiring: `server/src/lib/jobs/handlers/marketplaceReaderIngestHandler.ts` (`marketplace-reader-ingest`), registered strictly under `if (includeEnterprise)` in `server/src/lib/jobs/registerAllHandlers.ts` and forwarded in `ee/temporal-workflows/src/activities/job-activities.ts` (no recurring schedule).
  - Tests: `server/src/test/unit/integrations/marketplaceReaderRunner.test.ts`, `server/src/test/integration/marketplaceReaderRunner.integration.test.ts` (T002), updated `server/src/test/unit/integrations/marketplaceProviderRegistry.test.ts` and `server/src/test/integration/marketplaceEvidenceCore.integration.test.ts`.
- **Seams prepared for downstream slices (S3, S19):**
  - `MarketplaceRunnerLifecycleHooks.onPageCommitExtension(trx, ctx)` runs inside the exact same atomic page-commit transaction after CAS checkpoint advance and deduplicated observation inserts so S3 can layer completeness-driven removal (F007) and late/out-of-order tracking (F008) without rewriting the runner commit path.
  - `runMarketplaceReaderConformance` + `assertZeroIoCapabilityDiscovery` are vendor-agnostic and ready for reuse in S3 and S19 against procurement-only, consumption-only, and combined adapters.
  - S1 integration test (`marketplaceEvidenceCore.integration.test.ts`) rolls back any newer dependent EE migrations in reverse order before exercising S1 `down -> up` and restores with `migrate.latest()`, keeping S1 resilient as S2–S8 add dependent migrations.
- **Verification results:**
  - Unit, manifest & parity tests (`marketplaceProviderRegistry.test.ts`, `marketplaceReaderRunner.test.ts`, `tenantTableManifest.golden.test.ts`, `tenantTableManifest.scope.test.ts`, `forwardedJobNameParity.contract.test.ts`) — **5 files / 35 tests passed**
  - EE manifest test (`TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npx vitest run --root ee/temporal-workflows src/db/__tests__/tenantTableManifest.test.ts`) — **1 file / 13 tests passed**
  - Real PostgreSQL integration tests (`marketplaceEvidenceCore.integration.test.ts` + `marketplaceReaderRunner.integration.test.ts`) — **2 files / 11 tests passed** (S1 + T002 including crash between pages + resume, retryable recovery, invalid credentials with zero secret leakage, unsupported measure, durable row rejections alongside valid siblings, lease & commit-time CAS race, and reusable conformance suite on procurement, consumption, and combined fixtures)
  - `npm run lint:migrations` — **0 violations, 0 undecided**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (10,184 production source files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against migrated CE+EE DB — **passed** (687 deletion-order tables, 682 DB tenant tables, 1,277 FKs verified)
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

### Slice S3 — Ingestion Coverage, Removals, and Late / Out-of-Order Evidence (F007, F008, T003)

- **Release posture:** Dark (interprets and queries stored evidence only; zero routes, menus, UI, recurring schedules, or default registered providers; `defaultMarketplaceProviderRegistry` remains empty).
- **EE Migration:** `ee/server/migrations/20261218040000_create_marketplace_coverage_and_temporal_state.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, connection_id, ...)` PKs/FKs, unmerged-safe `citusDistribution.cjs` resolution, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, clean `down()`):
  - Tables:
    1. `marketplace_scope_coverage` — PK `(tenant, connection_id, source_id)`; stores exact-scope metadata (`account_scope`, `provider_namespace`, `stream_key`, `feed_mode`, `removal_semantics`), separates `latest_*` committed/failed run state from `last_complete_*` authoritative coverage (never erased by partial, unknown, non-authoritative, truncated, row-rejected, or failed runs), and persists active multi-page snapshot cycle accumulators (`active_snapshot_cycle_id`, `active_snapshot_authoritative`, `active_snapshot_has_unknown_completeness`, `active_snapshot_has_row_rejections`, `active_snapshot_pages_committed`) plus inferred-removal audit counters.
    2. `marketplace_snapshot_cycle_seen` — PK `(tenant, connection_id, source_id, snapshot_cycle_id, identity_id, measure)`; durably records every valid `(identity_id, measure)` observed across pages of a snapshot sweep (including S2-deduplicated records) so crash-resume and multi-page snapshots never falsely infer removal of unchanged subjects.
  - Index: `marketplace_observations_scope_effective_idx` (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`) on `(tenant, connection_id, source_id, identity_id, measure, effective_at, observed_at)`.
  - Registered as `{ scope: 'tenant' }` in `packages/db/src/lib/tenantTableMetadata.ts`, `server/migrations/utils/tenantDb.cjs`, `ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, and `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts` (696 total deletion-order tables after merging S5).
- **Implementation files:**
  - EE core: `ee/server/src/lib/integrations/marketplace/{coverageTemporal.ts,evidenceRepository.ts,runner.ts,fixtures.ts,conformance.ts,index.ts}`
  - CE inert stubs (`edition_unavailable` / empty reads, importing nothing from `ee/`): `packages/ee/src/lib/integrations/marketplace/{coverageTemporal.ts,evidenceRepository.ts,runner.ts,fixtures.ts,conformance.ts,index.ts}`
  - Tests: `server/src/test/unit/integrations/marketplaceCoverageTemporal.test.ts`, `server/src/test/integration/marketplaceCoverageTemporal.integration.test.ts` (T003), plus updated stub list in `marketplaceProviderRegistry.test.ts` and forward-compatible S2 rollback sequence in `marketplaceReaderRunner.integration.test.ts`.
- **Notes for downstream slices (S8, S16, S19):**
  - `runMarketplaceReader` wires `commitMarketplacePageCoverageAndRemovals` directly into its default atomic page-commit transaction (alongside `onPageCommitExtension`), so every run enforces strict absence-removal eligibility, multi-page crash-resume seen tracking, identity status reconciliation (`'removed'` iff all tracked measures resolve to `'removed'`; `'active'` on reactivation), and monotonic `first_observed_at`/`last_observed_at` updates.
  - S8 (reconciliation) and S16 (operator sync health) should consume `getMarketplaceScopeHealth`, `listMarketplaceScopeHealth`, `readAsOfMarketplaceEvidence`, `readAsOfMarketplaceScopeEvidence`, `readLatestMarketplaceEvidence`, `readLatestMarketplaceScopeEvidence`, and `readMarketplaceObservationHistory`. When stale (explicit `value_status: 'stale'`, expired `staleAfterMs`, or inactive connection/source), reads surface `effectiveStatus: 'stale'` and `stalenessReasons` alongside retained `lastGoodObservation` so billing never silently lowers quantities or prices.
  - S19 (conformance handoff) can compose `runMarketplaceCoverageTemporalConformance` alongside `runMarketplaceReaderConformance`.
- **Verification results:**
  - Unit, CE boundary & tenant manifest tests (`marketplaceProviderRegistry.test.ts`, `marketplaceReaderRunner.test.ts`, `marketplaceCatalogMapping.test.ts`, `marketplaceCoverageTemporal.test.ts`, `tenantTableManifest.golden.test.ts`, `tenantTableManifest.scope.test.ts`) — **6 files / 45 tests passed**
  - EE temporal manifest test (`TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npx vitest run --root ee/temporal-workflows src/db/__tests__/tenantTableManifest.test.ts`) — **1 file / 13 tests passed**
  - Real PostgreSQL integration tests (`marketplaceEvidenceCore.integration.test.ts`, `marketplaceReaderRunner.integration.test.ts`, `marketplaceCatalogMapping.integration.test.ts`, `marketplaceCoverageTemporal.integration.test.ts`) — **4 files / 22 tests passed** (S1 + S2/T002 + S4/T004 + S3/T003)
  - `npm run lint:migrations` — **0 violations, 0 undecided (1 file scanned)**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (10,199 files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against freshly migrated CE+EE DB — **passed** (694 deletion-order tables, 689 DB tenant tables, 1,309 FKs verified)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**
  - `npx tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target es2022 packages/ee/src/lib/integrations/marketplace/index.ts` — **passed**

### Slice S5 — Shared Licence Pools Allocate Seats Across Clients with Residuals Kept (F013, F014, T005)

- **Release posture:** Dark (additive EE schema, identity-partition resolver seam, pure lossless evaluators, persistence/read services, and inert CE stubs; no HTTP routes, UI components, menus, jobs, or billing mutations).
- **EE Migration:** `ee/server/migrations/20261218040000_create_marketplace_pool_allocation.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, ...)` PKs/FKs, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, no Citus-unsupported `EXCLUDE` constraints, unmerged-safe `citusDistribution.cjs` resolution).
  - Tables:
    1. `marketplace_pool_funding_links` — PK `(tenant, funding_link_id)`, UNIQUE `(tenant, pool_subject_mapping_id, subscription_subject_mapping_id)`; explicitly links one or more mapped procurement `subscription_term` subject mappings (different offers/suppliers/terms) to a single mapped consumption `pool` subject mapping with matching `service_id`, compatible `unit_of_measure`, and half-open `[effective_start, effective_end)` funding window.
    2. `marketplace_pool_allocation_shares` — PK `(tenant, allocation_share_id)`, UNIQUE `(tenant, pool_subject_mapping_id, allocation_subject_key, effective_start)`, partial UNIQUE `(tenant, pool_subject_mapping_id, allocation_subject_key) WHERE effective_end IS NULL`; persists effective-dated `[effective_start, effective_end)` shares with explicit `allocation_status` (`unique` | `unallocated` | `conflicting`), `client_id` / `candidate_client_ids` / `is_held` CHECK invariants, exact `numeric(20, 6)` quantity, explicit `unit`, `effective_date_basis` + `observed_at`, resolver confidence/partition provenance, and operator conflict-resolution provenance.
  - Registered as `{ scope: 'tenant' }` in `packages/db/src/lib/tenantTableMetadata.ts` and `server/migrations/utils/tenantDb.cjs`, and in Enterprise tenant deletion lifecycle (`ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts` — 690 total tables).
- **Implementation files:**
  - EE: `ee/server/src/lib/integrations/marketplace/{poolAllocationContracts.ts,poolAllocationRepository.ts,index.ts}`
  - CE inert stubs: `packages/ee/src/lib/integrations/marketplace/{poolAllocationContracts.ts,poolAllocationRepository.ts,index.ts}`
  - Unit & CE boundary tests: `server/src/test/unit/integrations/marketplacePoolAllocation.test.ts` (plus updated stub file list in `marketplaceProviderRegistry.test.ts`)
  - T005 DB integration test: `server/src/test/integration/marketplacePoolAllocation.integration.test.ts`
- **Notes for downstream slices (S8, S10, S13, S17):**
  - `MarketplaceIdentityPartitionResolver` (`poolAllocationContracts.ts`) is the pluggable seam for directory/Entra partition integrations and synthetic fixtures; `applyIdentityPartitionResolver` applies outcomes atomically inside `withTransaction` with `FOR UPDATE` locking, exact `[t0, T)` / `[T, null)` transfer handoffs, idempotent replay, and `overlap_conflict` rejection.
  - `readPoolAllocationAsOf` and `readPoolAllocationForPeriod` aggregate multi-subscription funding capacity from S1 `marketplace_observations` while counting pool assignments **exactly once**, keeping residual (`funded - assigned`) strictly at pool scope, and distinguishing `available`, `explicit_zero`, `missing`, `partial`, `unit_mismatch`, and `isOverAllocated` without silently treating missing evidence as `0`.
  - `readClientPoolAllocationsAsOf` and `readClientPoolAllocationsForPeriod` return client-scoped attributed shares and contiguous dated segments plus held-conflict exposure flags without leaking other clients' shares/IDs or attributing pool residual to any client.
  - Undated `linkSubscriptionToPool` calls default `effectiveStart` to `1970-01-01T00:00:00.000Z` so historical `asOf` reads see undated links while explicitly dated links still honor exact half-open `[effectiveStart, effectiveEnd)` boundaries.
- **Verification results:**
  - `npx vitest run --root server src/test/unit/integrations/marketplaceProviderRegistry.test.ts src/test/unit/integrations/marketplaceCatalogMapping.test.ts src/test/unit/integrations/marketplacePoolAllocation.test.ts ../packages/db/src/lib/tenantTableManifest.golden.test.ts ../packages/db/src/lib/tenantTableManifest.scope.test.ts --coverage.enabled=false` — **5 files / 35 tests passed**
  - `TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npx vitest run --root ee/temporal-workflows src/db/__tests__/tenantTableManifest.test.ts --coverage.enabled=false` — **1 file / 13 tests passed**
  - `REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceEvidenceCore.integration.test.ts src/test/integration/marketplaceCatalogMapping.integration.test.ts src/test/integration/marketplacePoolAllocation.integration.test.ts --coverage.enabled=false` — **3 files / 16 tests passed** (S1: 5, S4/T004: 6, S5/T005: 5)
  - `npm run lint:migrations` — **0 violations, 0 undecided (1 file scanned)**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (10,183 files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against migrated CE+EE DB — **passed** (690 deletion-order tables, 685 tenant-scoped DB tables, 1,297 FKs verified)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**
  - `npx tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target es2022 packages/ee/src/lib/integrations/marketplace/index.ts` — **passed**

### Slice S19 — Marketplace Adapter Author Guide & Runnable Conformance Command (F037, T019)

- **Release posture:** Dark (documentation, developer conformance CLI, independent example fixture adapter, and unit/integration tests only; zero routes, menus, UI, migrations, or default registered providers; `defaultMarketplaceProviderRegistry` remains empty).
- **Deliverables:**
  - Adapter Author Guide: `ee/docs/guides/marketplace-adapter-author-guide.md`
  - Independent fixture adapter (zero reuse of `fixtures.ts`, zero vendor credentials, zero Billing/Products/Workflows/Invoice imports): `ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts` (`procurement`, `consumption`, and `combined` modes)
  - Runnable conformance CLI: `ee/scripts/marketplace-conformance.ts`, `ee/scripts/vite.marketplace-conformance.config.mjs`, and root `package.json` script `"marketplace:conformance": "vite-node --config ee/scripts/vite.marketplace-conformance.config.mjs ee/scripts/marketplace-conformance.ts"`
  - Unit & guide-grounding tests: `server/src/test/unit/integrations/marketplaceAdapterConformance.test.ts`
  - Real-PostgreSQL T019 integration test: `server/src/test/integration/marketplaceAdapterConformance.integration.test.ts`
- **Design note for S20 / downstream adapter authors:**
  - The CLI runs through `vite-node` with a dedicated minimal alias config (`ee/scripts/vite.marketplace-conformance.config.mjs`) rather than `tsx --tsconfig ee/server/tsconfig.json` because root `package.json` sets `"type": "module"` while `ee/server/package.json` is CJS; `tsx` hits Node ESM/CJS named-reexport errors on `@ee/lib/integrations/marketplace` barrels when loading adapters outside `ee/server/`, whereas `vite-node` transparently transforms both `@ee/*` aliases and external `.ts` `--adapter` modules.
  - The CLI provisions an ephemeral PostgreSQL database (`marketplace_conformance_*`), merges CE+EE migrations into a temporary directory under `server/` (not `/tmp`), seeds two isolated tenants, executes both S2 (`runMarketplaceReaderConformance`) and S3 (`runMarketplaceCoverageTemporalConformance`) conformance suites plus a default-registry cleanliness check, and tears down both the ephemeral DB and temporary migration directory in `finally` even on failure.
- **Verification results:**
  - `npm run marketplace:conformance -- --help` — **exited 0** (clean usage output)
  - `npm run marketplace:conformance -- --adapter ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts --mode all` — **exited 0** (**27/27 checks passed** across `procurement`, `consumption`, and `combined` modes; `defaultMarketplaceProviderRegistry` clean; zero leftover `server/.ee-*` dirs or ephemeral DBs)
  - `npx vitest run --root server src/test/unit/integrations/marketplaceProviderRegistry.test.ts src/test/unit/integrations/marketplaceReaderRunner.test.ts src/test/unit/integrations/marketplaceCoverageTemporal.test.ts src/test/unit/integrations/marketplaceAdapterConformance.test.ts --coverage.enabled=false` — **4 files / 30 tests passed**
  - `REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceAdapterConformance.integration.test.ts --coverage.enabled=false` — **1 file / 4 tests passed** (S2+S3 conformance across procurement, consumption, combined; complementary procurement+consumption in one tenant with isolation and zero secret leakage; end-to-end CLI `--adapter ... --mode all --json` exit 0 with teardown; broken adapter exit 1 with teardown)
  - `npm run guard:ee-import-counterparts` — **passed** (10,199 production source files checked)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**


### Slice S8 — Contract Item Quantity-Authority Bindings, Period Reconciliation & Dependent Billing Holds (F020, F021, F024, T008)

- **Release posture:** Dark (additive EE schema, pure lossless BigInt evaluators, tenant-scoped binding repository, read-only reconciliation engine and dependent-only hold gate, single CE-safe `BillingEngine` bridge, and inert CE stubs; zero routes, server actions, menu entries, UI changes, recurring background jobs, or mutations to existing catalogue, contract, or billing tables).
- **EE Migration:** `ee/server/migrations/20261218050000_create_marketplace_contract_bindings.cjs` (`transaction: false`, Citus-distributed colocated with `tenants`, composite `(tenant, ...)` PK and FKs, no `ON DELETE CASCADE`/`SET NULL`, no triggers, no RLS, no `EXCLUDE` constraints, unmerged-safe `citusDistribution.cjs` resolution):
  - Table: `marketplace_contract_item_bindings` — PK `(tenant, binding_id)`, scoped to the actual client assignment (`client_contracts(tenant, client_contract_id)`, `contract_lines(tenant, contract_line_id)`, `service_catalog(tenant, service_id)`, optional `contract_line_service_configuration(tenant, config_id)`), optional `marketplace_subject_mappings(tenant, subject_mapping_id)` (required for `procured` and `assigned`), optional `marketplace_supplier_offers(tenant, supplier_offer_id)`, `cost_authority_policy`, `quantity_authority` (`cost_only` | `contracted` | `procured` | `assigned`), non-empty `measure` and `unit_of_measure`, positive `stale_after_ms`, half-open `[effective_start, effective_end)`, `status` (`active` | `inactive` | `archived`), partial unique indexes preventing duplicate active bindings at the same `(scope, measure, effective_start)` (both `config_id IS NULL` and `config_id IS NOT NULL`), and lookup indexes on scope, subject mapping, and supplier offer.
  - Registered in all 6 required locations (`packages/db/src/lib/tenantTableMetadata.ts`, `server/migrations/utils/tenantDb.cjs`, `scripts/lib/citus-shape-manifest.json`, `ee/temporal-workflows/src/db/tenantTableManifest.ts`, `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, and `ee/temporal-workflows/src/db/__tests__/tenantTableManifest.test.ts` — 701 total deletion-order tables).
- **Implementation files:**
  - EE: `ee/server/src/lib/integrations/marketplace/{contractBindingContracts.ts,contractBindingRepository.ts,reconciliationEngine.ts,index.ts}`
  - CE inert stubs: `packages/ee/src/lib/integrations/marketplace/{contractBindingContracts.ts,contractBindingRepository.ts,reconciliationEngine.ts,index.ts}`
  - CE-safe billing bridge & engine hook: `packages/billing/src/services/enterpriseMarketplaceBridge.ts`, `packages/billing/src/lib/billing/billingEngine.ts` (`filterHeldMarketplaceObligationsAndCharges`), `packages/types/src/interfaces/billing.interfaces.ts` (`IMarketplaceBillingHold` / `IBillingResult.marketplaceBillingHolds`)
  - Unit & CE boundary tests: `server/src/test/unit/integrations/marketplaceContractBindings.test.ts`, `packages/billing/tests/enterpriseMarketplaceBridge.ceContract.test.ts`, updated `server/src/test/unit/integrations/marketplaceProviderRegistry.test.ts`
  - T008 real-PostgreSQL integration test: `server/src/test/integration/marketplaceContractBindings.integration.test.ts`
- **Seams prepared for downstream slices (S9, S10, S13, S17):**
  - **S9 (issues lifecycle & replay):** `reconcileContractItemBindingForPeriod` / `reconcileClientBindingsForPeriod` return structured `actionableVariances`, `expectedVariances`, `provenance`, `lastGoodEvidence`, and `holdDecision` without persisting issue lifecycle rows so S9 can open/acknowledge/resolve/reopen issues from reconciliation outputs and re-run reconciliation after mapping repair.
  - **S10 (quantity revision application & mid-period settlement):** `MarketplaceContractItemBillingHold.quantityMutationHeld` gates automated quantity writes separately from `derivedChargeHeld`, while `MarketplaceContractItemReconciliationResult.proposedQuantity` and signed BigInt deltas (`quantityDeltaFromContracted`, `quantityDeltaFromBilled`) expose read-only targets for `procured`/`assigned` bindings.
  - **S13 (profitability & invoice snapshots) / S17 (UI/preview):** `MarketplaceContractItemBindingRow` captures `cost_authority_policy` and `supplier_offer_id` even on `cost_only` fixed bundles; `IBillingResult.marketplaceBillingHolds` surfaces held derived charges with typed `holdReasons` and `lastGoodEvidence` directly on `BillingEngine.calculateBilling(...)` results while keeping `cost_only` bundles, unbound items, and unaffected clients eligible.
  - **Concurrency & overlap enforcement:** `createContractItemBinding`, `closeContractItemBinding`, and `updateContractItemBindingStatus` serialize per `(tenant, clientContractId, contractLineId, serviceId, measure)` (omitting `configId`) via `pg_advisory_xact_lock(hashtextextended(...))` + `FOR UPDATE`, preventing line+service-wide (`config_id IS NULL`) vs config-specific (`config_id = <uuid>`) overlaps while keeping distinct non-null `config_id`s independent and permitting contiguous `[t0, T)` / `[T, t2)` handoffs.
  - **Scope-health & boundary hardening:** S3 scope incompleteness (`collectScopeIncompleteReasons`) treats any non-`'complete'` `latestCompleteness` or failed/interrupted `latestRunStatus` as `incomplete` even when `lastCompleteAt !== null` (preserving `lastGoodQuantity`), pool funding health inspects observed/custom/configured funding measures (not only `'purchased_seats'`), multi-subscription pool `lastGoodEvidence.quantity` is deterministically deduplicated per `fundingLinkId` and aggregated via exact BigInt micro-unit addition (`pickPreferredLastGoodQuantityPure` + `aggregatePoolLastGoodQuantitiesPure`) without mixing incompatible units, `BillingEngine.filterHeldMarketplaceObligationsAndCharges` safely normalizes both plain dates and full ISO timestamps, and `readPricingEvidenceForBinding` supplies a strictly-later `servicePeriodBoundaries` date for intra-day reconciliation windows.
- **Verification results:**
  - Unit & CE contract tests (`cd server && npx vitest run src/test/unit/integrations/marketplaceContractBindings.test.ts src/test/unit/integrations/marketplaceProviderRegistry.test.ts ../packages/billing/tests/enterpriseMarketplaceBridge.ceContract.test.ts --coverage.enabled=false`) — **3 files / 25 tests passed** (12/12 in `marketplaceContractBindings.test.ts`, 6/6 in `marketplaceProviderRegistry.test.ts`, 7/7 in `enterpriseMarketplaceBridge.ceContract.test.ts`; full 7-file billing+marketplace unit suite and 12-file manifest+marketplace suite previously passed)
  - EE temporal manifest test (`TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npx vitest run --root ee/temporal-workflows src/db/__tests__/tenantTableManifest.test.ts --coverage.enabled=false`) — **1 file / 13 tests passed**
  - Real PostgreSQL integration tests (`REQUIRE_DB=1 TEST_DB_PORT=5432 DB_HOST=127.0.0.1 DB_PORT=5432 npx vitest run --root server src/test/integration/marketplaceContractBindings.integration.test.ts --coverage.enabled=false`) — **3 consecutive runs × 1 file / 6 tests passed** (zero flakiness; asserts aggregated `40.000000` multi-subscription pool `lastGoodEvidence.quantity`, T008, `config_id IS NULL` vs `<uuid>` overlap enforcement/detection, partial/failed sync after `lastCompleteAt !== null`, custom funding measure S3 health, intra-day derived pricing window, and ISO `billingPeriod` normalization; full 6-file S1/S3/S4/S5/S6/S8 suite passed 35/35)
  - `node scripts/ci/migration-lint.mjs --files ee/server/migrations/20261218050000_create_marketplace_contract_bindings.cjs` and `npm run lint:migrations` — **0 violations, 0 undecided**
  - `npm run guard:citus-sql` — **passed**
  - `npm run guard:ee-import-counterparts` — **passed** (10,215 production source files checked)
  - `npx tsx scripts/validate-tenant-management.ts` against freshly migrated CE+EE DB — **passed** (701 deletion-order tables, 696 tenant-scoped DB tables, 1,346 FKs verified)
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w server run typecheck` — **passed**
  - `NODE_OPTIONS=--max-old-space-size=16384 npm -w ee/server run typecheck` — **passed**
  - `npx tsc --noEmit --strict --skipLibCheck --moduleResolution bundler --module esnext --target es2022 packages/ee/src/lib/integrations/marketplace/index.ts` — **passed**
