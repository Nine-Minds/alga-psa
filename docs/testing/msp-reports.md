# MSP reports review on MC12

The synthetic records below remain in `server_mc12` for browser and manual review.
Use [the local MSP sign-in](http://localhost:3112/auth/msp/signin) with the assigned
Hatter account. Open the client in a full page to see its **Money** card.

## Repeat the checks

From the worktree root, run the read-only checks against the existing records.

```sh
cd server
MC12_REPORTS=verify ../node_modules/.bin/vitest run --config scripts/vitest.reports-fixture.config.ts --reporter=verbose --silent=false
```

For a fresh migrated MC12 clone, run the same command with `MC12_REPORTS=seed`.
It uses the worktree's local Postgres secret and the internal Hatter user's tenant.
It inserts the client, two billing profiles, invoices, payments and inventory in
one transaction. An existing client with the fixture name is reused for checks
without updating it. A partial fixture will fail verification. The command prints
the generated IDs, which change on a fresh seed. No invoice delivery is involved.

The runner supplies the request identity and local database connection to the
server actions. It uses database permission checks and mounts the report components
in jsdom. On December 16, 2026 all six checks passed. Chromium could not start
under the macOS sandbox, so native browser rendering and download remain for
the browser stage.

## Receivables

1. Open [MC12 QA Receivables](http://localhost:3112/msp/clients/3255057f-cf8e-4b80-9a84-8c7f1b5e23b6).
   The profile summary and Money card data both returned one unpaid invoice,
   **$145.00** for **MC12 QA Branch** and **$145.00** for the entire client.
2. Open [Reports → AR Aging](http://localhost:3112/msp/reports/ar-aging).
   Under USD, expand MC12 QA Receivables. The rendered row showed **$145.00**
   and linked to [MC12-QA-OPEN](http://localhost:3112/msp/invoices/4499f9a9-045d-4d29-b2b3-62b8806cc993).
   This invoice is `partially_applied`, due December 5, with a null `finalized_at`.
   The stamped, cancelled **MC12-QA-VOID** for $99.00 was absent.
3. Set the as-of date to each day below. All three action results fell in
   **1–30 days**. Later review dates can move the balance to another bucket.

| As of | Ledger change | Actual outstanding |
| --- | --- | ---: |
| 2026-12-06 | December 1 invoice | $200.00 |
| 2026-12-08 | December 7 payment of $80.00 | $120.00 |
| 2026-12-16 | December 9 refund of $25.00 | $145.00 |

The December Statement is available through `getBillingProfileStatement` in
the verification command. There is no separate profile Statement screen in
this checkout. For December 1 through January 1 exclusive, the action returned
an opening balance of $0.00, exactly three lines (+$200.00, −$80.00, +$25.00)
and a closing balance of **$145.00**.

## Inventory

Open [Reports → Inventory Value](http://localhost:3112/msp/reports/inventory-value).
Find **MC12 QA Router** and use **Export CSV**. The table and the hub's CSV
builder returned the same location label in both tested languages.

```csv
MC12 QA Router,MC12-QA-SERIAL,No location,Yes,1,Per unit,123.45,USD
MC12 QA Router,MC12-QA-SERIAL,Kein Standort,Ja,1,Pro Einheit,123.45,USD
```

The new unit raised the USD total from $1,745.80 to **$1,869.25** (81 units).
GBP remained **£100.00** (10 units). The earlier hosted print check matched all
six pre-seed rows and both pre-seed totals. The new report has an additional row.

## Earlier browser evidence

[SLA Breach Rate at 90 days](http://localhost:3112/msp/reports/sla-breach?days=90)
in client mode showed one ticket for New New and Total, response **Not measured**
and resolution **100.0% (1 of 1)**. The generated CSV matched both rows.
That check captured CSV content without a native download event.

## Cleanup after review

Leave the fixture in place through manual review. For cleanup in `server_mc12`
only, use one transaction scoped to the Hatter tenant. Match both the IDs and
labels below. Stop if the records differ or have acquired other dependents.
Delete in the listed order, checking each affected row count before committing.

| Records | Original MC12 identifiers |
| --- | --- |
| Payments MC12-QA-PAY and MC12-QA-REFUND | `c5bbf9aa-6fcc-4714-94d5-e5b4665d6354`, `e4d841da-44eb-4647-ab00-aa3788a901fd` |
| Invoices MC12-QA-OPEN and MC12-QA-VOID | `4499f9a9-045d-4d29-b2b3-62b8806cc993`, `aff460ff-28cd-46cf-8d8b-8053e558ddb1` |
| MC12 QA Branch and Default profiles | `4c8dcd27-3893-4783-a87c-c9bae6c8fbd5`, `8ab6c4f3-d4fc-47eb-9631-ab567da8af36` |
| MC12 QA Receivables | `3255057f-cf8e-4b80-9a84-8c7f1b5e23b6` |
| Stock unit MC12-QA-UNLOCATED-01 | `d0e808b0-1aa8-4b49-9d9f-ea6cad8e3ea0` |
| Product inventory settings, then catalog product MC12-QA-SERIAL | Service ID `48aae759-eee9-482a-b355-fa8c08634cab` |

Keep the existing service type, Hatter account, tenant and all other rows.
