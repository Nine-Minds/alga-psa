# Pricebook Human Review handoff

## T18 browser run

Run from `ee/server/` against the pushed review revision:

```sh
npx playwright test src/__tests__/integration/price-book-csv-import.playwright.test.ts --project=chromium
```

Use the standard Playwright integration environment variables and a reachable app URL. The test creates a tenant and signs in through the MSP login page as its Admin user. Point the test, app, and migration worker at the same PostgreSQL database and configure the app and worker to share Redis and the job queue. To test with a tenant-specific `catalog-price-books` allowlist, choose an unused UUID, set it as `PRICEBOOK_SMOKE_TENANT_ID` for Playwright, and include it in `FEATURE_FLAG_TENANTS__CATALOG_PRICE_BOOKS` on the app and worker. The test grants `import_export:manage`, `billing:read`, `service:update`, and `service:create`, and sets CAD as the tenant's billing default.

The test uploads and maps a CSV, snapshots every persisted catalog price identity and value before preview, compares the full snapshot after preview, applies the book, checks persisted scheduled publication and rates, downloads the outcome report, and confirms the book appears in the UI. PostgreSQL dates are normalized from either `Date` or textual driver representations.

## Invoice reconciliation

The repeatable Northfield/Ridgeview walkthrough remains at `/home/robert/alga-reviews/pricebooks-csv-import-7e64b2e8/`. On the exact pushed revision, reset the fixture and start the app and migration worker. Before preview, generate actual recurring periods through the contract cadence synchronizer:

```sh
cd /home/robert/alga-copies/feature-pricebooks-csv-bulk-import-and-price-updates-for/server
TSX_TSCONFIG_PATH=tsconfig.json node --env-file=.env.local --import tsx scripts/prepare-pricebook-review-periods.ts
PRICEBOOK_REVIEW_STOP_AFTER_APPLY=1 node /home/robert/alga-reviews/pricebooks-csv-import-7e64b2e8/scripts/record-walkthrough.mjs
```

The period command prints the actual dates and fails unless each fixture has both a started period and a period beginning today or later. At the recorder's apply checkpoint, go directly to invoice generation and reconcile Northfield's catalog-following line and Ridgeview's custom-priced line against that exact preview before any further import, withdrawal, or reactivation. Compare service-period dates, invoice line rates, quantities, and totals; the detailed steps and expected comparison are in `scripts/invoice-reconciliation.md` in the review fixture. The recorder no longer schedules a one-week reactivation ahead of invoice evidence. Live T18 and invoice evidence remain pending until Human Review records them against the pushed revision.

## Repeatable local billing fixtures

These wired-database runs are builder evidence from the app-server-off test harness; they do not replace the live Northfield/Ridgeview walkthrough above. Run on the reviewed branch with the app server stopped:

```sh
cd /home/robert/alga-copies/feature-pricebooks-csv-bulk-import-and-price-updates-for/server
TZ=UTC TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks npx vitest run src/test/infrastructure/billing/catalogPricing/catalogPriceResolution.test.ts --coverage.enabled=false
TZ=Asia/Tokyo TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks npx vitest run src/test/infrastructure/billing/catalogPricing/catalogPriceResolution.test.ts --coverage.enabled=false
```

The invoice-backed metered fixtures use USD and the February 2023 service period (`2023-02-01` through `2023-03-01`). The catalog-following lines seed one approved 60-minute ticket entry and four usage units. Preview reports hourly catalog `$100/hour → $120/hour` and usage catalog `$2/unit → $3/unit`, identifies the service period, and leaves monthly revenue unestimated because future activity is unknown. After publication, the invoice charges 1 hour at `$120` (`$120` total) and 4 units at `$3` (`$12` total). The preview also shows the configured `$160/hour` technician rate; the fixture's internal user does not match that category, so its invoice correctly uses the catalog rate.

A separate hourly line has a configured `$175/hour` contract rate. Its preview classification is custom, the displayed rate stays `$175/hour` across a proposed catalog change, and its invoice remains `$175` for the 1-hour activity. A tiered usage line shows its configured `$1.50/unit` tier in the custom classification; the invoice covers four units for `$6` net after publication of a `$3/unit` catalog price. User-type selection is additionally exercised by the billing calculator regression; the database fixture cannot assign a `technician` value to `users.user_type` because that column only permits `internal` or `client`, so an invoice-backed matching technician user remains a live evidence gap.

The fixed-price cadence fixture invoices January first, then previews the same effective date and selects February (`2023-02-01` through `2023-03-01`) as the first unbilled affected period. Publishing `$120` for February and invoicing the next arrears cycle charges `$120`; the January invoice remains `$100`.

For ordinary catalog history, `pricebookCatalogPricing.integration.test.ts` calls `ServiceCatalogService.update` and `ProductCatalogService.update` through the REST service entry points. It confirms that a catalog edit appends today's row while older pricebook rows remain persisted. Human Review should repeat the service edit with the tenant's pricebook feature flag disabled, then inspect persisted old and new `service_prices` rows separately.

Run the ordinary REST edit with the pricebook flag disabled from `server/`. The fixture sets the tenant currency to CAD and removes explicit prices before calling the ordinary service update.

```sh
TZ=UTC TEST_DB_PORT=5474 TEST_DB_NAME=test_pricebooks npx vitest run src/test/integration/billing/pricebookCatalogPricing.integration.test.ts --coverage.enabled=false -t 'REST default_rate-only'
```

The fixture starts at CAD 1.00 and submits CAD 1.70. Inspect the dated rows after the update. The opening row is CAD 1.00 effective 1970-01-01. The edit adds CAD 1.70 effective on the UTC calendar date of the run. For the live comparison, record that date, both row identities and the service-period start on either side of the edit.
