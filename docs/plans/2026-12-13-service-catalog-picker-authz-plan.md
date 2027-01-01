# Design — searchServiceCatalogForPicker authz + cost masking (9f962d05)

## Problem
`packages/billing/src/actions/serviceActions.ts:220` — `searchServiceCatalogForPicker`
is guarded only by `withAuth` (session + tenant binding, no RBAC). A caller whose role
lacks `service:read`/`service:update` can enumerate the service catalog and read
`default_rate`, `cost` and `cost_currency`. Sibling readers (`getServices`,
`getServiceById`, `getServicesByCategory`) all call `hasCommercialReadPermission`, and
`getServiceCatalogCostInfo` already treats cost as internal (`service:update`).

## Change
1. At the top of the action (before `createTenantKnex`):
   `if (!await hasCommercialReadPermission(user)) return permissionError(COMMERCIAL_READ_DENIED_MESSAGE);`
   — identical to `getServices` (l.439-447).
2. Mask cost for callers without `service:update`: compute
   `const canViewCost = await hasPermission(user, 'service', 'update');` once, and in the
   row shaping set `cost`/`cost_currency` to `null` when `!canViewCost` (mirror
   `getServiceCatalogCostInfo`, l.404-437). Keep `default_rate` (commercial read already
   grants it) and the currency-rate resolution unchanged.
3. Return type stays `{items,totalCount}`; no client signature change (nulls are already
   optional on `CatalogPickerItem`).

## Tests
- caller lacking `service:read` → `permissionError` (no rows).
- caller with read but not update → items present, `cost === null`, `cost_currency === null`.
- caller with `service:update` → cost and currency present.

## Non-goals
Do not touch `activateDuePriceBookItems`, the pricebook/currency resolution, or the
shared search-predicate duplication (LEVERAGE note left in place).
