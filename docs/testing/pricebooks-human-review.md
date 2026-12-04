# Pricebook Human Review handoff

## T18 browser run

Run from `ee/server/` against the pushed review revision:

```sh
npx playwright test src/__tests__/integration/price-book-csv-import.playwright.test.ts --project=chromium
```

Use the standard Playwright integration environment variables and a reachable app URL. The helper `createTenantAndLogin` creates a unique tenant and logs the browser in as its Admin user. The test's direct database connection, the app server, and the migration worker must all point at the same PostgreSQL database; the app and worker must use the same Redis/job queue as the run environment. Enable the `catalog-price-books` feature flag for the created tenant (or configure the test environment to enable it for newly-created tenants). The test grants `import_export:manage`, `billing:read`, `service:update`, and `service:create`, and adds the tenant's CAD billing default itself.

The test uploads and maps a CSV, snapshots every persisted catalog price identity and value before preview, compares the full snapshot after preview, applies the book, checks persisted scheduled publication and rates, downloads the outcome report, and confirms the book appears in the UI. PostgreSQL dates are normalized from either `Date` or textual driver representations.

## Invoice reconciliation

The repeatable Northfield/Ridgeview walkthrough remains at `/home/robert/alga-reviews/pricebooks-csv-import-7e64b2e8/`. Human Review should run it on the exact pushed revision, apply one price book for both contracts, record the book date and actual service periods, then reconcile preview rates/deltas with invoice line rates/totals for Northfield (catalog-following) and Ridgeview (custom-priced). The walkthrough instructions reset their fixture after the run. Live T18 and invoice evidence are pending until recorded against that revision.
