# PRD: Purchase order write API

Source: ticket alga-2026-0003114. Date: 2026-11-11.

## Problem

Purchase orders can be listed, fetched and received against over REST, but every operation that creates or changes one is UI-only: creating a draft, adding, editing and removing lines, submitting, cancelling and deleting. An integration that learns about a purchase (an order placed with a supplier, a reorder request from the field) has no way to record it as a purchase order.

## Users

Integration developers, supplier and procurement connectors, and MCP agents acting for an MSP through an API key. MSP staff are affected only in that the UI keeps working unchanged.

## Goals

- Create a draft purchase order, with or without lines, over REST.
- Add, edit and remove lines on a purchase order over REST.
- Submit, cancel and delete a purchase order over REST.
- Behaviour, guards, permissions and events identical to the MSP UI.

## Non-goals

- Editing purchase order header fields after creation (vendor, expected date, ship-to, notes). The UI has no such action today; see open questions.
- Linking a purchase order or line to a ticket or project. That needs a data model change and its own plan.
- Approval chains, drop-ship creation from a sales order line (stays with the sales order flow).
- Any change to receiving, which is already exposed.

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
| POST | `/api/v1/inventory/purchase-orders` | `createPurchaseOrderDraftCore` (exists) | `purchase_order:create` |
| POST | `/api/v1/inventory/purchase-orders/{poId}/lines` | new `addPoLineCore` | `purchase_order:update` |
| PUT | `/api/v1/inventory/purchase-orders/{poId}/lines/{lineId}` | new `updatePoLineCore` | `purchase_order:update` |
| DELETE | `/api/v1/inventory/purchase-orders/{poId}/lines/{lineId}` | new `removePoLineCore` | `purchase_order:update` |
| POST | `/api/v1/inventory/purchase-orders/{poId}/submit` | new `submitPurchaseOrderCore` | `purchase_order:update` |
| POST | `/api/v1/inventory/purchase-orders/{poId}/cancel` | new `cancelPurchaseOrderCore` | `purchase_order:update` |
| DELETE | `/api/v1/inventory/purchase-orders/{poId}` | new `deletePurchaseOrderCore` | `purchase_order:delete` |

Every mutating route returns the hydrated purchase order in the shape `GET /purchase-orders/{poId}` returns (`PurchaseOrderApiRow`), except delete, which returns 204.

Create body: `vendor_id` (required), `currency_code`, `order_date`, `expected_date`, `ship_to_location_id`, `notes`, `lines[]` of `{ service_id, quantity_ordered, unit_cost?, cost_currency? }`. Line cost, currency and vendor SKU default from the vendor's price list through `resolvePoLineDefaults`, as in the UI.

Guards to preserve (all exist today inline in `purchaseOrderActions.ts`):

- Line currency must match the purchase order currency.
- `quantity_ordered` > 0.
- No line add or edit on a cancelled or received order; no edit of a cancelled order.
- A line that has received stock cannot be removed.
- Only a draft can be submitted, and only with at least one line; submit moves it to `open`.
- Cancel is idempotent on an already cancelled order, refused once any stock was received.
- Only a draft can be deleted.
- Header row lock (`forUpdate`) serializes submit, cancel and receive.

Events: create, submit and cancel publish the same `INVENTORY_PURCHASE_ORDER_*` events the actions publish.

Plumbing: `ApiInventoryController.execute` and the OpenAPI `Def` type currently know only `create`/`read`/`update` and `get`/`post`; both need `delete` and `put`/`delete`.

## UX

No UI change.

## Rollout

Additive routes, no migration, no feature flag. The refactor of server actions onto cores is behaviour-preserving and covered by the existing action tests.

## Open questions

- Should a header update route (`PUT /purchase-orders/{poId}`) be added? It needs a new core and a UI decision about which fields stay editable after submit. Left out so this plan is pure exposure of existing behaviour.
- The `ship_to_location_id` on create: should location write scope (`assertLocationWritable`) apply, as it does for receiving? Current UI create does not check it; keep parity unless Robert says otherwise.

## Acceptance criteria

- An API key holder with purchase order permissions can create a draft, add and edit lines, submit it, and then receive against it using only REST.
- Each guard above refuses over REST with the documented status code and leaves the order unchanged.
- The MSP UI behaves exactly as before, now calling the cores.
- All seven routes appear in the API registry with body schemas.
