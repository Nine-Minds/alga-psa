# Scratchpad: Vendor bill API

## Origin

Ticket alga-2026-0003114. Investigated on main on 2026-11-11.

## Discoveries

- Actions: `packages/inventory/src/actions/vendorBillActions.ts` (listVendorBills, getVendorBill, createVendorBill, createBillFromPo, setVendorBillStatus, openVendorBillsAging). No lib core exists yet for bills.
- Auto-export behaviour is pinned by `vendorBillActions.autoExport.test.ts`.
- RBAC resource `vendor_bill` was added in `server/migrations/20260701100000_create_vendor_bills.cjs`.
- `IVendorBill`, `IVendorBillLine`, `VendorBillStatus = draft | open | paid | void` in `packages/types/src/interfaces/inventory.interfaces.ts`.
- Related plan: `docs/plans/2026-07-10-vendor-bill-export-alignment-plan.md`.

## REST plumbing

- Routes: `server/src/app/api/v1/…/route.ts`, thin, calling a controller method.
- Controller: `server/src/lib/api/controllers/ApiInventoryController.ts` (`execute` wraps auth, tenant and permission check).
- Service: `server/src/lib/api/services/InventoryService.ts`.
- Schemas: `server/src/lib/api/schemas/inventorySchemas.ts`.
- Registry: `server/src/lib/api/openapi/routes/inventoryV1.ts` (the `Def` table currently supports only get and post, and a loose body).

## Decisions

- Rules live in a lib core shared by the server action and the REST service; no rule is written twice.
- Same RBAC resource and action as the UI; no new permission rows.
- Sibling plans: purchase-order-write-api, vendor-api, vendor-bill-api, project-materials-api (all dated 2026-11-11).

## Implementation

- The MSP actions and REST service call the same six transaction-scoped functions in `packages/inventory/src/lib/vendorBills.ts`. Creating a bill from a purchase order locks the order while reading its received lines and writing the bill.
- The status core locks the bill before validating the transition. A successful draft-to-open transition registers the existing accounting exporter on the transaction's after-commit queue. The exporter receives the root connection and runs asynchronously as before.
- F006 governs currency. REST uses the explicit currency, the linked purchase order currency, then the configured tenant currency. If none is available, REST returns a `currency_code` validation error. The existing UI resolves currency from the PO and tenant settings, retaining the existing inventory fallback for manual bills. Vendor price lists are outside this bill currency resolution, despite the general currency language in the PRD.
- Aging includes draft and open bills, matching the MSP dashboard. REST serializes monetary totals and bill-line amounts as numbers in integer minor units.

## Verification

- T001–T007 use the route handlers in `server/src/test/integration/inventoryApi.integration.test.ts`. The disposable PostgreSQL test run passed all 14 tests in the file, including concurrent opening and transaction rollback. The suite uses real API-key authentication and tests the MSP actions with an authenticated user context.
- T008 passed with `npm -w @alga-psa/inventory test -- src/actions/vendorBillActions.autoExport.test.ts` (6 tests). The status unit suite uses the production after-commit hook runner with a transaction double.
- T009 passed in `server/src/test/unit/api/vendorBillOpenApi.test.ts`. The same server Vitest run also passed the 20 existing inventory service tests and 22 billing export tests.
- `NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/inventory run typecheck -- --incremental false` passed. The selected inventory API entry points passed a scoped check extending the server configuration. The inventory package build passed with output directed to a temporary directory.
- `NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck -- --incremental false` passed. The default heap and an 8 GiB heap were insufficient for the full server project. The Next.js application build and browser walkthrough were outside these checks.
