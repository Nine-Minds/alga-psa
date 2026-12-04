# Pricebook Human Review handoff

## T18 browser run

Run from `ee/server/` against the pushed review revision:

```sh
npx playwright test src/__tests__/integration/price-book-csv-import.playwright.test.ts --project=chromium
```

Use the standard Playwright integration environment variables and a reachable app URL. The helper `createTenantAndLogin` creates a unique tenant and logs the browser in as its Admin user. The test's direct database connection, the app server, and the migration worker must all point at the same PostgreSQL database; the app and worker must use the same Redis/job queue as the run environment. Enable the `catalog-price-books` feature flag for the created tenant (or configure the test environment to enable it for newly-created tenants). The test grants `import_export:manage`, `billing:read`, `service:update`, and `service:create`, and adds the tenant's CAD billing default itself.

The test uploads and maps a CSV, snapshots every persisted catalog price identity and value before preview, compares the full snapshot after preview, applies the book, checks persisted scheduled publication and rates, downloads the outcome report, and confirms the book appears in the UI. PostgreSQL dates are normalized from either `Date` or textual driver representations.

## Invoice reconciliation

The repeatable Northfield/Ridgeview walkthrough remains at `/home/robert/alga-reviews/pricebooks-csv-import-7e64b2e8/`. On the exact pushed revision, reset the fixture and start the app and migration worker. Before preview, generate actual recurring periods through the contract cadence synchronizer:

```sh
cd /home/robert/alga-copies/feature-pricebooks-csv-bulk-import-and-price-updates-for/server
TSX_TSCONFIG_PATH=tsconfig.json node --env-file=.env.local --import tsx scripts/prepare-pricebook-review-periods.ts
PRICEBOOK_REVIEW_STOP_AFTER_APPLY=1 node /home/robert/alga-reviews/pricebooks-csv-import-7e64b2e8/scripts/record-walkthrough.mjs
```

The period command prints the actual dates and fails unless each fixture has both a started period and a period beginning today or later. At the recorder's apply checkpoint, go directly to invoice generation and reconcile Northfield's catalog-following line and Ridgeview's custom-priced line against that exact preview before any further import, withdrawal, or reactivation. Compare service-period dates, invoice line rates, quantities, and totals; the detailed steps and expected comparison are in `scripts/invoice-reconciliation.md` in the review fixture. The recorder no longer schedules a one-week reactivation ahead of invoice evidence. Live T18 and invoice evidence remain pending until Human Review records them against the pushed revision.
