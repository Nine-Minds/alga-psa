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
