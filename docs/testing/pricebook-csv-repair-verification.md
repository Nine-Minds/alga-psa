# Pricebook CSV repair verification

Repair validation on the PR #4413 worktree. Database-backed tests used the wired test database (`TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks`). The application server remained stopped.

## Repair behavior

- `python3 /tmp/pbd62-final-review.py` — exit 0; CAD blank-price product and service imports are rejected as price proposals while valid item-only creation remains possible; the ordinary quote picker returns no rate and `needs_price=true`. Log: `/tmp/pricebook-repair-cad-probe.log`.
- `python3 /tmp/pbd62-extra.py` — exit 0; JPY editor entry `1700` commits as 1700 minor units. Log: `/tmp/leadd62-quote-edit.log`.
- The two probes were compared with `/tmp/leadd62-review.log` and `/tmp/leadd62-quote-edit.log`, which recorded the original CAD zero-rate and JPY 170000 failures.
- `npm exec -- vitest run tests/quote/QuoteLineItemsEditor.test.tsx tests/billingActionsTenantFacade.contract.test.ts tests/quote/quoteActions.test.ts --reporter=dot` from `packages/billing` — exit 0; 3 files, 114 tests passed. Covers the editor commit boundary and tenant-scoped facade query contract. Evidence: `packages/billing/tests/quote/QuoteLineItemsEditor.test.tsx`, `packages/billing/tests/billingActionsTenantFacade.contract.test.ts`, `packages/billing/tests/quote/quoteActions.test.ts`.
- `npm exec -- vitest run src/components/billing-dashboard/quotes/QuoteForm.locations.test.tsx --reporter=dot` from `packages/billing` — exit 0; 17 passed, including ordinary quote behavior for missing price and deliberate zero. Evidence: `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.locations.test.tsx`.
- `npm exec -- vitest run src/components/settings/billing/ServiceCatalogManager.rollout.contract.test.tsx --reporter=dot` from `packages/billing` — exit 0; 6 passed, including retirement history and English/French copy. Evidence: `packages/billing/src/components/settings/billing/ServiceCatalogManager.rollout.contract.test.tsx`.
- `npm exec -- vitest run tests/quote/quoteActions.test.ts --reporter=dot` from `packages/billing` — exit 0; 83 passed. Evidence: `packages/billing/tests/quote/quoteActions.test.ts`.
- `TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks TZ=UTC npx vitest run src/test/integration/billing/pricebookCatalogPricing.integration.test.ts src/test/integration/billing/priceBookLifecycle.integration.test.ts src/test/integration/ampMigrationPipeline.integration.test.ts src/test/infrastructure/billing/catalogPricing/catalogPriceResolution.test.ts --coverage.enabled=false --maxWorkers=1 -t '^(?!.*persists typed custom asset fields through isolated Temporal forwarding)'` from `server` — exit 0; 4 files, 197 passed, 3 skipped. Includes mixed valid imports, zero-rate publication handling, retained item-only products/services, quote picker behavior, effective-date and lifecycle cases. Log: `/tmp/pricebook-repair-utc.log`.
- Same four-file command with `TZ=Asia/Tokyo` and `-t 'price book|reactivates today|hourly and usage|T9:|T10:|T12:'` — exit 0; 4 files, 79 passed, 121 deselected. Log: `/tmp/pricebook-repair-tokyo.log`.
- `TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks TZ=UTC npx vitest run src/test/integration/ampMigrationPipeline.integration.test.ts --coverage.enabled=false --maxWorkers=1 -t 'historically committed item-only imports'` from `server` — exit 0; 1 passed, 77 skipped; confirms historical item-only rows stay unpriced and quote creation requires a deliberate amount. Evidence: `server/src/test/integration/ampMigrationPipeline.integration.test.ts`.
- `TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks TZ=UTC npx vitest run src/test/integration/billing/catalogCreationProvenanceMigration.integration.test.ts --coverage.enabled=false --maxWorkers=1` from `server` — exit 0; 1 passed. Log: `/tmp/pricebook-repair-creation-migration.log`.
- Packaged Temporal worker build, `npm run build:workflow-worker` from `server` — exit 0. Log: `/tmp/pricebook-repair-worker-build.log`.
- Packaged worker integration test with `REAL_REDIS=1 AMP_PACKAGED_TEMPORAL_WORKER=1 TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks TZ=UTC npx vitest run src/test/integration/ampMigrationPipeline.integration.test.ts --coverage.enabled=false --maxWorkers=1 -t "preflights and publishes a price-book job through the built Temporal worker"` — exit 0; 1 passed. Repeated with `TZ=Asia/Tokyo` — exit 0; 1 passed. Logs: `/tmp/pricebook-repair-worker-utc.log`, `/tmp/pricebook-repair-worker-tokyo.log`.

## Build and static checks

- `NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck` from `packages/billing` — exit 0. Log: `/tmp/pricebook-repair-billing-typecheck.log`.
- `NODE_OPTIONS=--max-old-space-size=16384 npm run typecheck` from `server` — exit 0. Log: `/tmp/pricebook-repair-server-typecheck.log`.
- `npm run build` from `packages/billing` — exit 0. Log: `/tmp/pricebook-repair-billing-build.log`.
- `NODE_OPTIONS=--max-old-space-size=20000 NODE_ENV=production npm run build` from `server` — **exit 1 (failed)**. Next.js compiled and generated all 75 static pages and entered trace collection, then stopped during build finalization with `SecurityFatalError`: the installed Next.js version is affected by a known security vulnerability. Log: `/tmp/pricebook-repair-server-build.log`. The build output recommends upgrading Next.js; no upgrade was included in this scoped repair.
- `git diff --check` — exit 0 before commit.

## Outstanding human verification

On the pushed repair SHA, review the CAD blank-price import preview/report and ordinary quote picker first, then the JPY quote editor commit. Live confirmation and invoice walkthroughs remain for Human Review; prior walkthrough results are historical evidence only.
