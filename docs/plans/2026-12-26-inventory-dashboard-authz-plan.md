# Plan: authorize every section of the inventory dashboard

Card 3394c366 · ticket alga-2026-0003781 · finding f1 (high) from the review of PR #4134
Read at `0e32eb5133` (origin/main, 2026-12-25). Design only: no product code changes in this commit.

Paths are under `packages/inventory/src/` unless they start with another top-level directory.
"Action" is `actions/inventoryDashboardActions.ts`; "queries" is `lib/dashboardQueries.ts`.

## 1. Defect confirmation

**Confirmed by reading the code; not yet reproduced at runtime.** `getInventoryDashboardData` checks `inventory:read`
once (action:233-235), then runs every query for the whole tenant. Two gaps:

- **Permission gap.** Sales order, purchase order, vendor bill, quote, invoice, ticket, schedule, cycle count and
  transfer data is returned without the permission its own screen requires.
- **Client-scope gap.** A user limited to selected clients still receives other clients' names, IDs and amounts. Only
  the ghost ticket rows (action:386) and advance vendor returns (action:396) are narrowed today. The comment at
  action:381-385 says nothing else belongs to a client; the ownership manifest
  (`packages/db/src/lib/tenantTableManifest.ts`) says otherwise for `sales_orders`, `quotes`, `invoices`, `rma_cases`,
  `stock_units` and drop-ship `purchase_orders`.

Default roles: `inventory:read` is granted only to Admin, which also holds the other permissions
(`server/migrations/utils/permissions/catalog.cjs`). Exposure needs a custom role, or an Admin with a client-restricting
bundle. The page calls the action at `server/src/app/msp/inventory/page.tsx:82`; it is the only product caller.

### Permission names

There is no `quote:read` or `schedule:read`. Quote lists and invoice lists both require **`billing:read`**
(`packages/billing/src/actions/quoteActions.ts:149`, `invoiceQueries.ts:314`). `invoice:read` covers single PDFs and
history only. Schedules use **`user_schedule:read`** for your own calendar and calendars shared with you, and
**`user_schedule:update`** for everyone's (`packages/scheduling/src/actions/scheduleActions.ts:195-202`).

### Audit of every source

"Scope" is what a client-restricted viewer should see. "Clientless" rows are the MSP's own stock or paperwork.

| Source | Emitted as | Required in addition to `inventory:read` | Scope |
| --- | --- | --- | --- |
| Locations, tech count, currency (action:238-257) | header | none | not client data |
| Stock value, week-over-week change, dead stock (action:259-291, `queryValueWowDeltaByCurrency`, `queryDeadStock`) | footer, `dead_stock` row | none | omit for restricted viewers (D2) |
| On-hand and serialized counts, low stock, week movement counts | footer, `stock_*`, `van_shortage` | none | not client data |
| Open POs (action:296-329) | `receiving_today`, `po_partial` | `purchase_order:read` | clientless, or `drop_ship_client_id` in scope |
| Margin this month and last (action:331-362) | `margin_mtd` | `sales_order:read` | omit for restricted viewers, as the Margin report does |
| `queryUnbilled` stock and drop-ship halves (queries:428-489) | `unbilled`, `unbilled_so`, `unbilled_dropship`, `in_play_cents` | `sales_order:read` | `sales_orders.client_id` |
| `queryGhostWeek` rows | `ghost_week`, `unbilled.ghost`, `ghost_tech` | `ticket:read` | tickets, already narrowed |
| `queryGhostWeek` median from `ticket_materials` | ghost dollar estimates | `ticket:read` | **not narrowed today**; narrow by `ticket_materials.client_id` |
| `queryPriceCreep` sales order half | `price_creep_so`, `margin_mtd.price_creep` | `sales_order:read` | `sales_orders.client_id` |
| `queryPriceCreep` quote half | `price_creep_quotes`, `margin_mtd.price_creep` | `billing:read` | `quotes.client_id` |
| `queryDeployments` orders | `deployments`, `cutover` | `sales_order:read` | `sales_orders.client_id` |
| `queryDeployments` feeder POs | `feeder`, `backordered`, at-risk status, receiving `hot` and `flag` | `sales_order:read` and `purchase_order:read` | via the order |
| `queryPipeline` quotes | `pipeline.quotes` | `billing:read` | `quotes.client_id` |
| `queryPipeline` booked, fulfilling | `pipeline.booked`, `.fulfilling` | `sales_order:read` | `sales_orders.client_id` |
| `queryPipeline` blocked on a PO | `blocked_count`, part of `fulfilling` | `sales_order:read` and `purchase_order:read` | via the order |
| `queryPipeline` invoiced this week | `pipeline.invoiced_week` | `billing:read` | `invoices.client_id` |
| `queryBillCreep`; overdue bills (action:460-475) | `price_creep_bill`, `bills_overdue` | `vendor_bill:read` | clientless, or linked PO's drop-ship client in scope |
| `queryVanContext` jobs today | `jobs_today`, red band on `van_shortage` | `user_schedule:read` for the viewer's own van, `user_schedule:update` for others | counts only, no client data |
| `queryVanContext` inbound transfer | `in_transit`, `transfer_from`, `dispatched_at` | `stock_transfer:read` | not client data |
| `queryCountApprovals` | `count_approval` | `cycle_count:read` | not client data |
| `queryRmaReceivables`; RMAs opened this week | `rma_receivables`, `rma_vendor`, week count | none | clientless, or `rma_cases.client_id` in scope |
| Dead units owed (action:439-458) | `rma_client` | none | `rma_cases.client_id` in scope |
| `queryOverdueAdvanceVendorReturns` | `rma_vendor_return` | none | already filtered; no change |
| `queryOverdueLoaners` | `overdue_loaner` | none | joined `clients` row, as `loanersOutReport` does |
| `queryWarrantyExpiring` total and top clients | `warranty` | none | clientless, or `stock_units.client_id` in scope |

### Related actions

- `openPosWidget` and `openSosWidget` (`actions/inventoryReportingActions.ts:479,499`) return full PO and SO rows on
  `inventory:read`. Neither has a product caller. Fixed here (D5).
- Already correct: `openVendorBillsAging`, `loanersOutReport`, `listRmaCases`.

Work outside this card is tracked on the internal board.

### The removed coverage exception cannot be restored as it was

Commit `74d85da311` in PR #4134 removed the dashboard's entry from `READ_COVERAGE_PINNED`. Putting it back would
**fail CI**:

- The dashboard is no longer reported as a violation.
- `checkPinned` rejects a pin that is not a violation (`coverageDefinitions.ts:333-342`).
- The contract passes on `0e32eb5133` with no pin (5 of 5 tests, run 2026-12-26).

Section 2 replaces the pin with a contract specific to this dashboard.

## 2. Mechanism

New file `lib/dashboardAccess.ts`, resolved once per request before any query:

```ts
interface DashboardAccess {
  can: {
    salesOrders: boolean; purchaseOrders: boolean; vendorBills: boolean;
    billing: boolean; tickets: boolean; transfers: boolean; cycleCounts: boolean;
    ownSchedule: boolean; allSchedules: boolean;
  };
  scope: ReportClientScope;   // resolveReportClientScope(trx, { tenant, user })
}
```

Rules:

1. **Skip, don't filter afterwards.** Without the permission the query does not run, and its result is `null`.
2. **Narrow in SQL, before `LIMIT` and aggregation.** Otherwise totals leak and `queryDeployments`' `limit(3)` returns
   too few rows. Each client-owned query takes the scope as a **required** argument, so a caller cannot forget it.
3. **Use the existing scope layer.** `scope.narrowAnchors(query, [{ table, alias }])` applies the declared ownership.
   It hides rows with no client, so one small helper handles nullable owners: "no client, or client in scope".
   Rows that name a client always use the strict form.
4. **Mixed sections split by source.** Price creep, pipeline and deployments run each half only when allowed. Without
   `purchase_order:read`, deployments carry no feeder, no backorder count and no at-risk status, because all three
   come from POs.
5. **Totals use emitted data only.** `in_play_cents`, `attention_count`, `urgent_count`, `unbilled.total` and
   `price_creep.at_risk` are summed after gating. No hidden amount feeds a visible number.
6. **Van shortages** without schedule access omit `jobs_today` and stay amber, so the colour does not reveal the
   tech's schedule. Calendars shared with the viewer are not counted; this errs towards hiding.
7. **Failures stay closed.** If scope resolution throws, the action throws and the page shows its load error.

`ghostTicketNarrowing` will accept the resolved scope instead of resolving it again. The name must stay in the action:
`packages/reporting/src/catalog/reportEnforcement.contract.test.ts:107` checks for it.

**Replacement for the pin:** a contract test holding a table-to-gate map for the dashboard. It fails when the action or
its query file reads a table missing from the map. This proves each source was classified; the database tests in
section 4 prove the gates work.

## 3. Files and UI behaviour

| File | Change |
| --- | --- |
| `lib/dashboardAccess.ts` | New: permissions, scope and nullable-owner helper |
| `actions/inventoryDashboardActions.ts` | Resolve access once; gate each source; nullable sections; totals after gating; correct the comment at 381-385 |
| `lib/dashboardQueries.ts` | Required scope argument on client-owned queries; split price creep, pipeline, deployments, van context |
| `lib/ghostUsageScope.ts` | Accept a resolved scope; keep `getGhostUsageReport` working |
| `actions/inventoryReportingActions.ts` | Only if D5 is accepted: permission checks on the two widgets |
| `components/InventoryDashboard.tsx`, `components/dashboard/{MoneyBand,RailTiles,FooterStrip}.tsx` | Render only sections that are present |
| `server/src/app/msp/inventory/page.tsx` | Update the `EMPTY` value to the new type |
| `lib/dashboardQueries.unbilled.db.test.ts`, `server/src/test/integration/loanerCheckout.integration.test.ts`, `server/src/test/unit/inventory/inventoryDashboardAuthorization.test.ts` | Update call signatures and mocks |

No migration, new permission or new role grant.

**Hidden is different from empty.** A section the viewer may not read is `null` and its tile is not rendered. A section
they may read with no rows keeps today's empty state. Showing `$0` for hidden data would be false. The nullable type
makes the compiler flag every component that must handle it.

- `unbilled`: the sales order and ghost parts are separately nullable; the tile goes when both are null.
- `pipeline`: each stage is nullable; the tile goes when all are null. `blocked_count` is hidden without PO access.
- `margin_mtd`: margin figures and the price creep notice are separately nullable.
- `receiving_today`, `ghost_week`, footer value fields: nullable; tile or stat not rendered.
- The money band uses as many columns as it has tiles, so no gaps appear.
- Attention rows simply do not appear, and the filters keep working.
- No per-section error or "ask your admin" message, which would advertise what is hidden. Without `inventory:read` the
  action still returns today's permission error.

A user with every permission and no client restriction must see exactly what they see now.

## 4. Regression tests, written first

New: `server/src/test/integration/inventory/inventoryDashboardAuthorization.db.test.ts`. The `.db.test.ts` name puts it
in the workspace database lane (`server/vitest.workspace-db.config.ts`). It calls the real action on real Postgres,
following `server/src/test/integration/reports/inventoryValueReport.integration.test.ts`: session and permission
answers are supplied by the test; queries, scope resolution and published bundles are real.

Fixture: clients A and B, each with a distinctive name and distinctive amounts, and rows for **every** source in the
audit table, plus clientless RMAs and stock and a van with a job today. A guard test asserts the full-access result
contains every section and attention kind, so a missing fixture cannot make a negative test pass.

| # | Viewer | Expect | On main |
| --- | --- | --- | --- |
| 1 | All permissions, unrestricted | Every section and exact totals | Passes on values; pins no regression |
| 2 | `inventory:read` only | No SO, PO, bill, quote, invoice, ticket, schedule, transfer or count data; stock, loaner and RMA data remain | Fails |
| 3 | `inventory:read` plus one permission, for each | Only that section appears; the others stay null | Fails |
| 4 | SO without PO access | Deployments present; no feeder, backorder or at-risk status | Fails |
| 5 | All permissions, limited to client A | A's exact amounts; clientless stock and RMAs kept; B absent; margin and stock value absent | Fails |
| 6 | Limited to A, B has the three earliest deployments | A's deployment still returned | Fails |
| 7 | Limited to no clients | No client-owned rows | Fails |
| 8 | Own schedule only, then all schedules | Own van's jobs; then every van's | Fails |
| 9 | Without `inventory:read` | Permission error, no query run | Passes; must keep passing |

- Tests 2, 5 and 7 also search the serialized response for B's name, IDs, document numbers and amounts, to catch leaks
  through a field nobody listed.
- Test 2 also records SQL through Knex's `query` event and asserts no statement reads a gated table. This proves the
  queries are skipped rather than discarded.
- Component tests: a null section renders no tile, an empty section renders its empty state, full data is unchanged.
- The table-to-gate contract from section 2, plus the existing read-coverage and report-enforcement contracts.

Record the failing run on unchanged product code before the fix. Then capture the page as a full-access user, an
inventory-only user and a client-restricted user for Human Review.

## 5. Decisions for Human Review

| # | Question | Recommendation |
| --- | --- | --- |
| D1 | Do unbilled sales order amounts need `billing:read` as well as `sales_order:read`? | **`sales_order:read` only.** The sales order list already shows the same invoiceable amount with it. |
| D2 | Should client-restricted viewers see tenant-wide stock value, week change and dead stock value? | **No.** The Inventory Value report refuses them the same figures. Keep unit counts and low stock, which they need to reorder. |
| D3 | Require `sales_order:read` for the Margin tile? | **Yes.** |
| D4 | Require `ticket:read` for the ghost tile? | **Yes.** |
| D5 | Fix `openPosWidget` and `openSosWidget` on this card? | **Yes.** Same defect, one permission check each, no product caller. |
| D6 | Accept the dashboard contract in place of the old coverage exception? | **Yes.** The old entry would fail CI. |

**Release note:** custom roles with `inventory:read` alone will lose tiles they see today. Administrators must grant the
matching read permission to bring them back.

### Follow-ups, not fixed here

1. Dashboard page: a denied `inventory:read` shows zeros instead of an access message (`page.tsx:83-84`).
2. "Jobs today" ignores recurring entries, and unbilled totals add different currencies together. Existing accuracy
   issues, unrelated to authorization.
