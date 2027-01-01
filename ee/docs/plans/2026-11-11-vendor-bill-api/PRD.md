# PRD: Vendor bill API

Source: ticket alga-2026-0003114. Date: 2026-11-11.

## Problem

Vendor bills (what the vendor invoiced, optionally against a purchase order) can only be created and moved through their statuses in the MSP UI. An integration that receives a supplier invoice or order charge cannot record it, so the accounting export that vendor bills feed has to be driven by hand.

## Users

Integration developers, supplier and procurement connectors, and MCP agents acting for an MSP through an API key. MSP staff are affected only in that the UI keeps working unchanged.

## Goals

- List and fetch vendor bills over REST.
- Create a vendor bill directly, or from what has been received on a purchase order.
- Move a bill through its statuses (draft, open, paid, void).
- Read the open bills aging summary.
- Behaviour, guards, permissions and accounting export side effects identical to the MSP UI.

## Non-goals

- Three-way match, bill line editing after creation, credits and returns.
- Any change to what the accounting export sends.
- Payment recording beyond the existing paid status.

## Shared context

The inventory purchasing surface (purchase orders, vendors, vendor price lists, vendor bills) is fully usable from the MSP UI through server actions in `packages/inventory/src/actions/`, but the REST API under `/api/v1/inventory` only covers reading purchase orders and receiving stock. An external system (a supplier connector, a field app, an MCP agent) can see a purchase order and receive against it, but cannot create one, bill it, or manage the vendor it is placed with. Ticket alga-2026-0003114 is the request that surfaced the gap; the gap applies to every tenant using inventory.

Four sibling plans close it, one pull request each:

- `2026-11-11-purchase-order-write-api`
- `2026-11-11-vendor-api`
- `2026-11-11-vendor-bill-api`
- `2026-11-11-project-materials-api`

They are independent (none needs another on main first). The three inventory plans all add to `ApiInventoryController`, `InventoryService`, `inventorySchemas.ts` and `openapi/routes/inventoryV1.ts`, so whichever lands second rebases over the first.

## Approach common to all four

- **One core, two callers.** Business rules live in a transaction-scoped core function in the owning package's `lib/`. The server action and the REST service both call it. This is the shape `receivePoLineCore` and `createPurchaseOrderDraftCore` already have. Where a rule currently sits inline in a server action, move it into a core and make the action a thin caller. Do not re-implement a rule in the REST service.
- **Same permissions as the UI.** The REST route checks the same RBAC resource and action the server action checks. No new permission rows.
- **Same events as the UI.** Any workflow or domain event the action publishes is published by the REST path too, after commit.
- **Errors by meaning.** Missing record: 404. Bad input: 400 with the field path. A refused state transition or uniqueness clash: 409. The core throws typed errors; the action maps them to its translated messages, the service maps them to HTTP.
- **Registry.** Every new route is registered in the OpenAPI registry with a real request body schema (not the loose body), so it appears in the API registry that MCP and integrations search.
- **Currency.** Amounts are integer minor units with an explicit currency code. A missing currency resolves from the vendor's price list, then the tenant default, exactly as the UI does. Nothing hardcodes a currency.

## API

| Method | Path | Core | Permission |
|---|---|---|---|
| GET | `/api/v1/inventory/vendor-bills` | new `queryVendorBills` | `vendor_bill:read` |
| GET | `/api/v1/inventory/vendor-bills/{billId}` | new `queryVendorBill` | `vendor_bill:read` |
| POST | `/api/v1/inventory/vendor-bills` | new `createVendorBillCore` | `vendor_bill:create` |
| POST | `/api/v1/inventory/purchase-orders/{poId}/vendor-bills` | new `createVendorBillFromPoCore` | `vendor_bill:create` |
| POST | `/api/v1/inventory/vendor-bills/{billId}/status` | new `setVendorBillStatusCore` | `vendor_bill:update` |
| GET | `/api/v1/inventory/vendor-bills/aging` | new `queryOpenVendorBillsAging` | `vendor_bill:read` |

List supports pagination and filters `status`, `vendor_id`, `po_id`. Get returns the bill with its lines and vendor name.

Create body: `vendor_id` and `bill_number` (required), `po_id`, `bill_date`, `due_date`, `currency_code`, `notes`, `lines[]` of `{ service_id?, description?, quantity, unit_cost }`. Amounts are integer minor units.

Guards to preserve (inline today in `vendorBillActions.ts`):

- Vendor must exist; a given `po_id` must exist.
- Line quantity is a positive integer; unit cost is a non-negative integer.
- Bill from a purchase order is refused when nothing has been received on it; its lines are the received quantities.
- Status moves follow the existing transition table; a disallowed move is a 409.
- Bill number uniqueness as enforced by the table.

Side effect to preserve: the status move that triggers accounting auto-export in the UI (covered by `vendorBillActions.autoExport.test.ts`) triggers it identically from REST. The trigger moves into, or is called from, the core so there is one place that decides it.

A new `'vendor_bill'` value is added to `InventoryApiResource`.

## UX

No UI change.

## Rollout

Additive routes, no migration, no feature flag. The refactor of server actions onto cores is behaviour-preserving and covered by the existing action tests.

## Open questions

- Status as `POST …/status` with a body versus one route per transition: chosen the single route because the UI action is a single `setVendorBillStatus` with a transition table.
- Whether an integration-created bill should be able to opt out of auto-export, for tenants whose accounting system also imports the same supplier's purchases directly. Not in this plan; it is a duplicate-entry policy question to settle before a supplier connector is built.

## Acceptance criteria

- An API key holder with vendor bill permissions can bill a received purchase order, open the bill and mark it paid using only REST, and the accounting export fires as it does from the UI.
- Each guard above refuses with the documented status code and writes nothing.
- The MSP UI behaves exactly as before.
- All six routes appear in the API registry with body schemas.
