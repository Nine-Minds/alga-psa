# Scratchpad: Non-Billable & Contract-Covered Ticket Materials, Delivery Asset Ownership, and $0 SO Dashboard Filtering

## Prerequisite PR #4290 (and PR #3925) Integration Notes

- **PR #4290** (`[2/2] feat(inventory): deliver serialized ticket materials as assets`, `refs/pull/4290/head`, branch `feature/ticket-serialized-materials` on fork `LightningManGTS/alga-psa`) already contains **PR #3925** (`[1/2] feat(tickets): add fixed-fee services and editable ticket charges`) combined (~160 files).
- **Status at planning time (2026-12-01):**
  - CLA: `SUCCESS`
  - Mergeability: `CONFLICTING` with `main`
  - CI: Citus, Temporal, Browser (CE + EE + fresh-install-e2e), Guards all `SUCCESS`; only `unit / Server unit shard 2` failing.
- **What PR #4290 / #3925 already delivers:**
  - `asset_associations` auto-linking on ticket/project material delivery (`packages/inventory/src/lib/assetLink.ts`, `packages/inventory/src/lib/materials.ts`)
  - Live SWR Assets-card cache refresh via `@alga-psa/core/assetCacheKeys` (`matchEntityAssetsCacheKeys`) in `TicketMaterialsCard.tsx`
  - `unwindDeliveredAsset` (`assetLink.ts`) + `findLatestUnitDelivery` (`consume.ts`) wired into `removeMaterialInTransaction` (`materials.ts`) and `restockReturnActions.ts`
  - Serialized quantity locked to `1` in `TicketMaterialsCard` and `TicketChargeEditDialog`
  - `server/migrations/20261124120000_add_default_asset_metadata.cjs` + `assetDefaultMetadata.ts` + `QuickAddProduct.tsx` default spec fields
  - Shared `TicketChargeTable.tsx`, `TicketChargeEditDialog.tsx`, `updateTicketMaterial`, and atomic `claimTicketChargeSources` (`packages/billing/src/lib/billing/ticketChargeClaims.ts`)
- **Slice 1 plan:** Import `refs/pull/4290/head` (preserving contributor commit authorship), resolve conflicts + `Server unit shard 2`, allow review adjustments, and land on `main`. Once merged, close PR #3925 and PR #4290 as superseded/moot.
- **Parallel slice:** `F016` (`dashboardQueries.ts` `$0` SO filter) touches zero files in PR #4290 and has `dependsOn: []`.

## Key Codebase References

### Ticket Materials & Core (post-Slice 1)
- `server/migrations/20260101093000_create_ticket_project_materials.cjs` — original `ticket_materials` and `project_materials` tables (tenant-distributed).
- `packages/types/src/interfaces/material.interfaces.ts` — `ITicketMaterial`, `IProjectMaterial`.
- `packages/inventory/src/lib/materials.ts` — canonical `addMaterial`, `listMaterials`, `deleteMaterial`, `queryCatalogPickerItems`.
- `packages/tickets/src/actions/materialCatalogActions.ts` — `addTicketMaterial`, `listTicketMaterials`, `deleteTicketMaterial`, `updateTicketMaterial` (from #3925), `searchServiceCatalogForPicker`.
- `packages/billing/src/actions/materialActions.ts` — billing-permission material action wrappers.
- `packages/tickets/src/lib/ticketDataSource.ts` & `nativeTicketDataSource.ts` — ticket data source interface + native implementation.
- `packages/tickets/src/components/ticket/TicketMaterialsCard.tsx`, `TicketChargeTable.tsx`, `TicketChargeEditDialog.tsx` — ticket Materials UI card, shared charge table, and unbilled edit dialog.
- `server/src/lib/api/services/TicketService.ts` & `ApiTicketController.ts` — REST API for `/api/v1/tickets/{id}/materials`.

### Billing Exclusion & Reporting Touchpoints
- `packages/billing/src/lib/billing/billingEngine.ts` — pulls `ticket_materials` where `is_billed = false` into recurring invoices; add `billing_mode = 'billable'`.
- `packages/billing/src/actions/ticketInvoiceActions.ts` (`getTicketBillableItems`, `generateTicketInvoice`) — filter `billing_mode = 'billable'`.
- `packages/billing/src/services/invoiceService.ts` (`validateManualInvoiceSourceLinks`) — reject non-billable/contract-covered rows.
- `packages/billing/src/lib/billing/ticketChargeClaims.ts` (`claimTicketChargeSources`, from #3925) — add `AND source.billing_mode = 'billable'` for `ticket_material`.
- `packages/inventory/src/lib/ghostUsage.ts` — checks `EXISTS (SELECT 1 FROM ticket_materials ...)` so non-billable/contract-covered materials naturally prevent false ghost-usage flags.
- `packages/inventory/src/lib/dashboardQueries.ts` (`queryGhostWeek`) — computes median only over `tm.is_billed = true`, so non-billable rows will not skew the median estimate.
- `packages/inventory/src/actions/restockReturnActions.ts` (`removeDeliveringMaterialLine`, from #4290) — checks `!material.is_billed`; verify unbilled non-billable/contract-covered restock unwinds cleanly.

### Active Client Contracts Lookup Pattern
- `packages/tickets/src/actions/ticketBentoActions.ts` (~L344-358) — queries `client_contracts as cc` joined with `contracts as c` where `cc.client_id = ticket.client_id`, `cc.is_active = true`, `c.status = 'active'`.

### Delivery Asset Creation & Ownership (post-Slice 1)
- `server/migrations/20260702141000_add_default_asset_type.cjs` and `server/migrations/20261124120000_add_default_asset_metadata.cjs` (from #4290) — exact pattern for adding `default_asset_ownership` to `product_inventory_settings`.
- `packages/inventory/src/lib/consume.ts` — `recordStockConsumption` builds `PendingAssetLink` when `settings.creates_asset_on_delivery && opts.client_id`.
- `packages/inventory/src/lib/assetLink.ts` (`createAndLinkDeliveredAsset`) — already reads `default_asset_type` + `default_asset_metadata` and creates `asset_associations`; add `default_asset_ownership` read and `p.assetOwnership ?? settings?.default_asset_ownership ?? 'client'`.
- `packages/billing/src/components/settings/billing/QuickAddProduct.tsx` — add **Default asset ownership** inside `{inv.creates_asset_on_delivery && (...)}` alongside `Default asset type` and `BuiltinAssetSpecFields`.
- `packages/inventory/src/actions/productInventorySettingsActions.ts` — add `default_asset_ownership` to create/update actions (using #4290's `tenantDb` + `forUpdate()`).
- `packages/inventory/src/actions/salesOrderActions.ts` (`getSalesOrder`), `fulfillmentActions.ts` (`fulfillSalesOrderLine`), `packages/billing/src/actions/salesOrderInvoicingActions.ts` (`fulfillAndInvoiceSoLine`), `packages/inventory/src/components/SalesOrderDetail.tsx`.

### Inventory Dashboard $0 Sales Order Filtering (Independent of Slice 1)
- `packages/inventory/src/lib/dashboardQueries.ts` (`queryUnbilled` ~L417-445) — add `COALESCE(SUM(GREATEST(l.quantity_fulfilled - l.quantity_invoiced, 0) * l.unit_price), 0) > 0` to match `listInvoiceableSalesOrdersForBilling` and `SalesOrdersManager`'s `Ready` badge.

## Decisions

1. **Slice 1 lands PR #4290 first:** XO Plan Breakdown stacks slices `after` each other on `main`; bringing in `refs/pull/4290/head` as Slice 1 lets Robert review/tweak #4290 before it lands and lets Slices 2..N build directly on #4290's abstractions with zero merge conflicts.
2. **Explicit `billing_mode` instead of overloading `rate = 0`:** A `$0.00` rate override on a `billable` material is still a billable line item (for MSPs who want a `$0` line printed on a client invoice). `non_billable` and `contract_covered` explicitly exclude the material from invoicing and unbilled balances while preserving inventory consumption, unit COGS, and history.
3. **Optional `contract_id` on `contract_covered`:** Allows attribution to an active client contract without blocking technicians when an agreement is tracked outside a specific Alga contract record.
4. **CE placement:** Every touched module and table lives in CE (`packages/inventory`, `packages/tickets`, `packages/assets`, `packages/billing`, `packages/core`, `packages/ui`, `server/migrations`).
