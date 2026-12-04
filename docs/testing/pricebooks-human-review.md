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
