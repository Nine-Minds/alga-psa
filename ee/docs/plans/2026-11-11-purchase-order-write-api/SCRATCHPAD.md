# Scratchpad: Purchase order write API

## Origin

Ticket alga-2026-0003114. Investigated on main on 2026-11-11.

## Discoveries

- Existing REST: GET list, GET one, POST line receive (`server/src/app/api/v1/inventory/purchase-orders/`).
- Actions with inline rules: `packages/inventory/src/actions/purchaseOrderActions.ts` (addPoLine, updatePoLine, removePoLine, deletePurchaseOrder, submitPurchaseOrder, cancelPurchaseOrder).
- Cores that already exist: `createPurchaseOrderDraftCore`, `resolvePoLineDefaults`, `receivePoLineCore`, `queryPurchaseOrder(s)` in `packages/inventory/src/lib/purchaseOrders.ts`.
- REST service hydration: `InventoryService.hydratePurchaseOrder` gives the response shape.
- There is no header-update action in the UI either.
- `IPurchaseOrderLine.source_so_line_id` is the only line link; no ticket or project link exists in the schema.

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
