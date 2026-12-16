# PRD: Non-Billable & Contract-Covered Ticket Materials, Delivery Asset Ownership, and $0 Sales Order Dashboard Filtering

Date: 2026-12-01.

## Problem

Deploying hardware from inventory to a client as MSP-owned or contract-included equipment (such as Hardware-as-a-Service laptops or managed endpoints included in an agreement) cannot currently be completed cleanly through a service ticket or a zero-dollar sales order:

1. **Ticket materials are locked to the catalog selling price and always billable.** `TicketMaterialsCard` renders the catalog price as read-only and has no non-billable, contract-covered, or `$0.00` override option. Any material added to a ticket stays `is_billed = false`, contributes to the unbilled total on the ticket, appears in Quick Invoice, and gets swept onto the client's next billing run by `billingEngine`.
2. **Delivered assets always default to Client-owned.** When a serialized product with `creates_asset_on_delivery` is delivered (via a ticket material, project material, sales order fulfillment, or drop-ship confirmation), `createAndLinkDeliveredAsset` omits `ownership`, causing `createAsset` to default every auto-created asset to `client`. There is no product-level default ownership setting (`client` vs `msp`) and no per-delivery override.
3. **Zero-dollar sales orders clutter the Inventory Dashboard's Needs Attention feed.** When a fulfilled `$0.00` sales order is left uninvoiced in Manual invoice mode, Billing's invoiceable sales order list (`listInvoiceableSalesOrdersForBilling`) and the Sales Orders table's `Ready` badge already hide it (`amount <= 0`), but `queryUnbilled` on the Inventory Dashboard checks `quantity_fulfilled > quantity_invoiced` without filtering zero-dollar amounts, raising a permanent `$0.00 — shipped, still not invoiced` alert.

## Prerequisite Base: PR #4290 (includes PR #3925)

Open PR **#4290** (`refs/pull/4290/head`, stacked on open PR **#3925**) already implements major foundational parts of the serialized ticket-material delivery flow and refactors nearly every file this feature touches:

- **Already delivered by PR #4290 / #3925 (do not re-implement):**
  - Automatic `asset_associations` linking of delivered serialized assets to the parent ticket or project (`packages/inventory/src/lib/assetLink.ts`, `packages/inventory/src/lib/materials.ts`).
  - Live Assets-card SWR cache revalidation without page reload via `@alga-psa/core/assetCacheKeys` (`matchEntityAssetsCacheKeys`) in `TicketMaterialsCard.tsx`.
  - Clean delivery unwind (`unwindDeliveredAsset` + `findLatestUnitDelivery`) on unbilled material delete and serialized restock (`materials.ts`, `restockReturnActions.ts`).
  - Serialized quantity locked to `1` on ticket material add and edit.
  - Product default asset specifications (`product_inventory_settings.default_asset_metadata`, `assetDefaultMetadata.ts`, `QuickAddProduct.tsx`).
  - Shared `TicketChargeTable.tsx`, `TicketChargeEditDialog.tsx`, `updateTicketMaterial`, and atomic version-checked `claimTicketChargeSources` (`packages/billing/src/lib/billing/ticketChargeClaims.ts`).
- **Strategy:** Slice 1 brings in PR #4290 (`refs/pull/4290/head`, preserving original contributor commits/authorship), resolves its current merge conflicts with `main` and its single failing CI check (`unit / Server unit shard 2`), and allows any review adjustments before landing it on `main`. Once Slice 1 lands, PR #3925 and PR #4290 are superseded and closed as moot. All ticket-material billing-mode and asset-ownership slices stack `after` Slice 1 and build directly on its abstractions (`TicketChargeTable`, `TicketChargeEditDialog`, `claimTicketChargeSources`, `assetLink.ts`, `QuickAddProduct.tsx`).
- **Independent work:** Filtering `$0.00` sales orders out of the Inventory Dashboard (`queryUnbilled`) touches no files from PR #4290 and has no dependency on Slice 1.

## Users

- **MSP technicians and dispatchers** deploying stocked serialized or non-serialized hardware during service tickets.
- **Inventory and procurement managers** configuring product defaults, fulfilling sales orders, and monitoring the Inventory Dashboard attention feed.
- **Billing administrators** running recurring invoices and ticket quick-invoices who must not accidentally bill contract-included or MSP-owned hardware.
- **API / MCP integrations** adding ticket materials over `/api/v1/tickets/{id}/materials`.

## Goals

1. **Incorporate and land PR #4290 (and #3925) as the base slice:**
   - Import `refs/pull/4290/head` onto a branch targeting `main` (preserving commit authorship), resolve merge conflicts with `main`, fix the failing `unit / Server unit shard 2` check, and pass full CI so downstream slices build cleanly on `main`.
2. **Ticket material billing modes and price override:**
   - Support three billing modes on `ticket_materials`: `billable` (default), `non_billable`, and `contract_covered` (with an optional active client `contract_id`).
   - Allow editing the unit price (including `$0.00`) in `TicketMaterialsCard` (on add) and in `TicketChargeEditDialog` / `updateTicketMaterial` (while unbilled) when `billable`; lock the unit price to `$0.00` when `non_billable` or `contract_covered`.
   - Exclude `non_billable` and `contract_covered` ticket materials from unbilled ticket totals (`TicketChargeTable`), Quick Invoice (`getTicketBillableItems` / `generateTicketInvoice`), manual invoice source validation (`invoiceService`), atomic claiming (`claimTicketChargeSources`), and recurring billing runs (`billingEngine`).
   - Preserve stock consumption, per-unit acquisition cost (`cogs_cost`), inventory movement history, ghost-usage recognition, and delete/restock reversal + `unwindDeliveredAsset` semantics for all billing modes.
3. **Selectable asset ownership (per product and per delivery):**
   - Add `default_asset_ownership` (`'client' | 'msp'`, nullable; defaults to `'client'`) to `product_inventory_settings` and expose it in `QuickAddProduct` under **Creates asset on delivery** alongside `Default asset type` and `BuiltinAssetSpecFields`.
   - Allow overriding `asset_ownership` (`'client' | 'msp'`) during delivery on Ticket Materials and Sales Order Fulfillment (prefilled from the product's `default_asset_ownership`, falling back to `'client'`).
   - Resolve ownership in `createAndLinkDeliveredAsset` as `override ?? settings.default_asset_ownership ?? 'client'`, while continuing to omit `asset_tag` so the tenant's Unique Asset Tags sequence assigns the tag automatically and continuing to link the asset to the ticket via PR #4290's `asset_associations` wiring.
4. **Filter `$0` sales orders out of the Inventory Dashboard unbilled feed:**
   - Update `queryUnbilled` in `packages/inventory/src/lib/dashboardQueries.ts` so both `from_stock` and `drop_ship` unbilled queries require positive uninvoiced monetary value (`> 0`), matching Billing's `listInvoiceableSalesOrdersForBilling` and `SalesOrdersManager`'s `Ready` badge rule.

## Non-goals

- Adding non-billable or contract-covered billing modes to `project_materials` (projects already have `billing_destination` including `on_hold` and editable rate).
- Automatic contract-line allowance counting or automated HaaS recurring lease billing from ticket materials; `contract_covered` records attribution to an active client contract and suppresses duplicate per-item invoicing.
- Adding `billing_mode` to `ticket_fixed_fee_services` introduced in PR #3925 (keep `TicketChargeTable` backward-compatible so `TicketFixedFeeServicesCard` continues working unchanged).
- Changing how Inventory Margin Report calculates margin on `$0` sales orders.
- Changing `Loan Out` or `Retire` workflows.

## Architecture & Data Model

All affected packages (`packages/inventory`, `packages/tickets`, `packages/assets`, `packages/billing`, `packages/core`, `packages/ui`, `packages/types`) and migrations (`server/migrations/`) are Community Edition (CE). Keep all schema changes additive and backward-compatible with running code on `main`, following Citus tenant-distribution rules.

### 1. Base Integration (Slice 1 — PR #4290)

- Fetch `refs/pull/4290/head` into the slice branch, preserving original commit authorship.
- Merge/rebase onto current `main`, resolving conflicts (including tenant table manifests, migrations, and i18n/locale files).
- Diagnose and fix the failing `unit / Server unit shard 2` suite and verify full CI passes (unit, integration, Citus migrations, Temporal, browser).
- Once merged to `main`, PR #3925 and PR #4290 can be closed as superseded/moot.

### 2. Database Migrations (`server/migrations/`, stacked after Slice 1)

1. **`ticket_materials` billing mode and contract link:**
   - Add `billing_mode TEXT NOT NULL DEFAULT 'billable'` with CHECK constraint `billing_mode IN ('billable', 'non_billable', 'contract_covered')`.
   - Add `contract_id UUID NULL` (with tenant-scoped index and Citus-safe composite FK `(tenant, contract_id) -> contracts(tenant, contract_id) ON DELETE SET NULL` using `ensureCompositeFk` from `server/migrations/utils/citusDistribution.cjs`, or write-boundary validation matching distributed-table conventions).
   - Guard with `hasColumn` for idempotency. Existing rows automatically backfill to `billing_mode = 'billable'`, `contract_id = NULL`.
2. **`product_inventory_settings` default asset ownership:**
   - Add `default_asset_ownership TEXT NULL` with CHECK constraint `default_asset_ownership IS NULL OR default_asset_ownership IN ('client', 'msp')`.
   - Guard with `hasColumn` for idempotency. Existing rows remain `NULL` and resolve to `'client'`.

### 3. Canonical Core, Billing Exclusion & Server Actions

- **Shared types (`packages/types/src/interfaces/material.interfaces.ts`, `packages/types/src/interfaces/inventory.interfaces.ts`):**
  - Export `TicketMaterialBillingMode = 'billable' | 'non_billable' | 'contract_covered'`.
  - Add `billing_mode: TicketMaterialBillingMode`, `contract_id?: string | null`, and read-only `contract_name?: string | null` to `ITicketMaterial`.
  - Add `default_asset_ownership?: AssetOwnership | null` to `IProductInventorySettings`.
- **Canonical materials core (`packages/inventory/src/lib/materials.ts`):**
  - Extend `AddMaterialInput` with `billing_mode?: TicketMaterialBillingMode`, `contract_id?: string | null`, and `asset_ownership?: AssetOwnership | null`.
  - Validate `billing_mode` for `parent_type === 'ticket'`:
    - Default to `'billable'` when omitted.
    - When `billing_mode` is `'non_billable'` or `'contract_covered'`, require `rate === 0` (reject positive rates with `MaterialValidationError` on `rate`).
    - When `contract_id` is supplied: require `billing_mode === 'contract_covered'` and verify that the contract exists for the tenant, has `status = 'active'`, and is actively assigned to the ticket's `client_id` in `client_contracts` (`is_active = true`). Reject invalid, inactive, or foreign-client contracts with `MaterialValidationError` on `contract_id`.
    - When `billing_mode === 'billable'`, accept any finite integer `rate >= 0` (explicit `$0` override allowed).
  - Forward `asset_ownership` into `recordStockConsumption` -> `PendingAssetLink` (alongside PR #4290's `manufacturer`, `parentType`, `parentId`, `createdBy`).
  - Left-join `contracts` on `(tenant, contract_id)` in `listMaterials` for tickets so UI rows display `contract_name` (never raw UUIDs).
  - Extend `queryCatalogPickerItems` to project `COALESCE(pis.creates_asset_on_delivery, false) as creates_asset_on_delivery` and `pis.default_asset_ownership`.
- **Unbilled ticket material updates (`packages/tickets/src/actions/materialCatalogActions.ts`):**
  - Extend PR #3925's `updateTicketMaterial` so unbilled ticket materials can update `rate`, `billing_mode`, and `contract_id` in addition to `quantity` and `description` (applying the same validation rules as `addMaterial`, keeping `quantity` locked to `1` for serialized materials, and bumping `updated_at` so PR #3925's optimistic version checks in `claimTicketChargeSources` invalidate any stale invoice previews).
- **Billing exclusion (`packages/billing`):**
  - `packages/billing/src/lib/billing/billingEngine.ts`: filter `tm.billing_mode = 'billable'` when querying unbilled `ticket_materials`.
  - `packages/billing/src/actions/ticketInvoiceActions.ts`: filter `tm.billing_mode = 'billable'` in both `getTicketBillableItems` and `generateTicketInvoice`.
  - `packages/billing/src/services/invoiceService.ts`: in `validateManualInvoiceSourceLinks`, reject any `ticket_material` whose `billing_mode !== 'billable'`.
  - `packages/billing/src/lib/billing/ticketChargeClaims.ts` (`claimTicketChargeSources`, introduced in PR #3925): add `AND source.billing_mode = 'billable'` for `sourceKind === 'ticket_material'` so the atomic DB claim can never mark a non-billable or contract-covered material billed.
  - Verify `packages/inventory/src/lib/ghostUsage.ts` continues to treat non-billable and contract-covered ticket materials as recorded materials (no false ghost-usage flags) while `queryGhostWeek` median billing calculations remain limited to `is_billed = true`.
  - Verify `restockReturnActions.ts` (`removeDeliveringMaterialLine` from PR #4290) handles returned units cleanly for unbilled non-billable/contract-covered deliveries (removing the unbilled line and calling `unwindDeliveredAsset`).
- **Asset ownership on delivery (`packages/inventory/src/lib/assetLink.ts`, `packages/inventory/src/lib/consume.ts`, `packages/inventory/src/actions/`):**
  - Extend `PendingAssetLink` with optional `assetOwnership?: AssetOwnership | null`.
  - In `createAndLinkDeliveredAsset`, read `default_asset_type`, `default_asset_metadata`, and `default_asset_ownership` from `product_inventory_settings`, resolve `ownership = p.assetOwnership ?? settings?.default_asset_ownership ?? 'client'`, and pass `ownership` into `createAsset(req)`. Continue omitting `asset_tag` for automatic Unique Asset Tag assignment and keep PR #4290's `asset_associations` insert and `revalidatePath`.
  - `productInventorySettingsActions.ts`: accept and persist `default_asset_ownership` (`'client' | 'msp' | null`) in create/update settings actions (following PR #4290's `tenantDb` + `forUpdate()` pattern).
  - `salesOrderActions.ts` (`getSalesOrder`): project `COALESCE(pis.creates_asset_on_delivery, false) as creates_asset_on_delivery` and `pis.default_asset_ownership` on `SalesOrderLineDetail`.
  - `fulfillmentActions.ts` (`FulfillSalesOrderLineInput` / `fulfillSalesOrderLine`) and `salesOrderInvoicingActions.ts` (`fulfillAndInvoiceSoLine`): accept optional `asset_ownership?: AssetOwnership | null` and forward it into `PendingAssetLink`.
  - `dropShipActions.ts`: automatically inherits product `default_asset_ownership` through `createAndLinkDeliveredAsset`.
- **Action wrappers & REST API:**
  - Update `packages/tickets/src/actions/materialCatalogActions.ts`, `packages/billing/src/actions/materialActions.ts`, `packages/tickets/src/lib/ticketDataSource.ts`, and `packages/tickets/src/lib/nativeTicketDataSource.ts` to pass `billing_mode`, `contract_id`, and `asset_ownership`, and add `listClientActiveContractsForMaterial(clientId)` (returning `{ contract_id, contract_name }` for active contracts assigned to that client, reusing the `client_contracts` + `contracts` query pattern from `ticketBentoActions.ts`).
  - Update `server/src/lib/api/services/TicketService.ts`, `ApiTicketController.ts`, Zod validation schemas, and OpenAPI definitions for `POST /api/v1/tickets/{id}/materials` and `GET /api/v1/tickets/{id}/materials` so API callers have full parity (`billing_mode`, `contract_id`, `asset_ownership`, and `rate >= 0`).
- **Inventory Dashboard `$0` Sales Order filter (`packages/inventory/src/lib/dashboardQueries.ts`):**
  - In `queryUnbilled`, require `COALESCE(SUM(GREATEST(l.quantity_fulfilled - l.quantity_invoiced, 0) * l.unit_price), 0) > 0` in the `HAVING` clause (in addition to fulfilled > invoiced), so `$0.00` fulfilled sales orders are excluded from `unbilled.from_stock.rows`, `unbilled.dropship.so_count`, and the `Needs attention` stream.

## UX / UI Notes

Use existing standard components (`CurrencyInput`, `CustomSelect`, `Badge`) and respect the selected product/client currency (never hardcode `"USD"`). Never display raw UUIDs.

### 1. Ticket Materials (`TicketMaterialsCard.tsx`, `TicketChargeTable.tsx`, `TicketChargeEditDialog.tsx`)

- **Add Material form (`TicketMaterialsCard.tsx`):**
  - **Billing mode** (`CustomSelect`): `Billable` (default), `Non-billable`, `Covered by contract`.
  - **Contract** (`CustomSelect`, shown only when `Covered by contract` is selected): lists the client's active contracts by name (optional — allows "No specific contract" or choosing a contract; shows a friendly empty hint if the client has no active contracts).
  - **Price & Currency:**
    - Keep the currency selector when multiple catalog prices exist (or show the currency label for single price; if a product has no configured `service_prices` yet, still allow entering `$0.00` for `non_billable` / `contract_covered` using the tenant/client default currency).
    - When `Billable`: replace the static price display with an editable `CurrencyInput` seeded with the selected catalog selling price, allowing any value `>= 0` (including `$0.00`). Show the catalog list price as subtle helper context when overridden.
    - When `Non-billable` or `Covered by contract`: display `$0.00` (read-only / disabled) and show `$0.00` as the line total.
  - **Asset ownership** (`CustomSelect`, shown when the selected product has `creates_asset_on_delivery` and serialized units available): `Client-owned` / `MSP-owned`, prefilled from the product's `default_asset_ownership` (defaulting to `Client-owned`).
  - Keep PR #4290's serialized quantity lock (`quantity = 1`) and `refreshAssets()` SWR revalidation on add/delete.
- **Shared charge table (`TicketChargeTable.tsx`, from PR #3925):**
  - Extend `ChargeRow` with optional `statusLabel`, `statusVariant`, `subtitle`, and `includeInUnbilledTotal` (defaulting to `!row.billed` so `TicketFixedFeeServicesCard` is unchanged).
  - `TicketMaterialsCard` maps status badges to `Billed` (`default`), `Pending` (`outline`), `Non-billable` (`secondary`), and `Contract covered` (`secondary`, displaying `contract_name` in subtitle when linked), and sets `includeInUnbilledTotal = material.billing_mode === 'billable' && !material.is_billed`.
- **Unbilled edit dialog (`TicketChargeEditDialog.tsx`, from PR #3925):**
  - When editing an unbilled ticket material, allow updating `billing_mode`, optional `contract_id`, and `rate` (`CurrencyInput`, locked to `$0.00` for non-billable/contract-covered) alongside `quantity` (locked when serialized) and `description`. Keep fixed-fee service editing unchanged.

### 2. Product Inventory Settings (`QuickAddProduct.tsx`, extended from PR #4290)

- Inside the `{inv.creates_asset_on_delivery && (...)}` section alongside **Default asset type** and `BuiltinAssetSpecFields`, add a **Default asset ownership** `CustomSelect` with options `Client-owned` (`client`) and `MSP-owned` (`msp`), defaulting to `Client-owned`.

### 3. Sales Order Fulfillment Dialog (`SalesOrderDetail.tsx`)

- When fulfilling a serialized line whose product has `creates_asset_on_delivery` enabled, show an **Asset ownership** `CustomSelect` (`Client-owned` / `MSP-owned`) prefilled from `line.default_asset_ownership ?? 'client'`, and pass the chosen value into `fulfillAndInvoice`.

## Risks & Rollout Notes

- **PR #4290 merge risk & attribution:** Slice 1 imports ~160 files from `refs/pull/4290/head` (which includes PR #3925). Preserve original commit authorship (do not strip contributor attribution), verify Citus migrations (`20261130100000_create_ticket_fixed_fee_services.cjs` and `20261124120000_add_default_asset_metadata.cjs`), and review any requested changes before merging Slice 1 to `main`.
- **Citus compatibility:** Migrations on `ticket_materials` and `product_inventory_settings` are purely additive (`ALTER TABLE ... ADD COLUMN` with defaults/nullable) and safe for rolling deployments while older app code is still live. Composite FKs must include the `tenant` distribution column.
- **No accidental billing regressions:** Existing `ticket_materials` rows default to `billing_mode = 'billable'`, preserving 100% of existing billing, quick-invoice, profitability, and COGS behavior.
- **Zero-dollar billable override vs non-billable:** A `billable` material explicitly overridden to `$0.00` still flows through invoicing if the MSP wants a `$0` line item visible on the client's invoice; `non_billable` and `contract_covered` bypass invoicing completely.

## Acceptance Criteria

1. Slice 1 lands PR #4290 (including PR #3925) cleanly on `main` with conflicts resolved and green CI, enabling PR #3925 and PR #4290 to be closed as superseded/moot.
2. On a service ticket, a technician can add (or edit while unbilled) a serialized laptop from inventory as **Non-billable** or **Covered by contract** (optionally picking an active client contract) — or as **Billable** with an overridden `$0.00` (or custom) price — and select **MSP-owned** (prefilled from the product's default).
3. Saving the ticket material removes the serialized unit from available stock, records its `consume` movement with actual unit acquisition cost (`cogs_cost`), auto-creates a client asset marked **MSP-owned** with an auto-generated **Unique Asset Tag** and product default specs, links that asset to the ticket's **Assets** card, and refreshes the Assets card live.
4. Non-billable and contract-covered ticket materials leave no unbilled balance on the ticket, do not appear in Quick Invoice, and are never picked up or claimed by recurring billing runs.
5. Product inventory settings persist **Default asset ownership** (`Client-owned` / `MSP-owned`), which prefills both Ticket Materials and Sales Order Fulfillment and applies to drop-ship deliveries.
6. Fulfilled `$0.00` sales orders (both from-stock and drop-ship) do not appear as unbilled alerts in the Inventory Dashboard's **Needs attention** feed.
7. All REST API ticket material endpoints support and validate the new fields with updated OpenAPI schemas.
