# Design: finish catalog read authorization around `getServices` (9cc2fc7b)

Plan only. Line numbers are from `0e32eb5133` (`origin/main` on 2026-12-26).

## Summary

**The reported defect is already fixed.** At the reviewed merge (`c4f03b632ef2`), billing's `getServices`
checked only `withAuth`. It has since been closed in two steps:

- `5cc3d9a3c1` (2026-11-13) added the commercial read check, and a DB test for it.
- `1d06e3e179` (2026-12-13, PR #4785) masked cost, gated the price readers, and added unit tests.

**The same class of leak is still open next door.** Other server actions return cost without `service:update`,
or prices with no permission check at all. This plan closes those with one shared rule.

## 1. Defect and callers

### What the finding named (closed)

| Action in `packages/billing/src/actions/serviceActions.ts` | Commercial read | Cost masked |
| --- | --- | --- |
| `getServices` :482, `getServicesRecoverable` :677 (wraps it) | yes | yes |
| `getServiceById` :679, `getServicesByCategory` :1231 | yes | yes |
| `searchServiceCatalogForPicker` :227 | yes | yes |
| `getServicePrices` :1537, `getServicePrice` :1557, `getServiceCatalogRatesForCurrency` :395 | yes | no cost returned |

### What is still open

| # | Action | Gap | Who can use it |
| --- | --- | --- | --- |
| A | `packages/projects/src/actions/materialCatalogActions.ts` `searchServiceCatalogForPicker` :146, `getServicePrices` :159 | No permission check. `assertResourceOperationOpen` stops only co-managed seat technicians; it returns early for client users (`resolverGovernedEvaluation`). Returns rates, **cost** and all price rows. | **Portal users** and any internal user |
| B | `serviceActions.ts` `getServiceCatalogCostInfo` :447 | Masks cost, but returns `default_rate` with no read check | Portal users and any internal user, given service ids |
| C | `getServices` in `packages/{projects,scheduling,integrations}/src/actions/serviceCatalogActions.ts` | Gated, but selects `sc.*`, so **cost** is returned | Internal users with `service:read` or `billing:read`, no `service:update` |
| D | `packages/clients/src/lib/billingHelpers.ts` `getServicesAsync` :366 | Gated, but `shared/billingClients/services.ts` `getServices` selects cost | Same as C |
| E | `packages/tickets/src/actions/materialCatalogActions.ts` `searchServiceCatalogForPicker` :103 | Gated on `service:read` + `inventory:read`, but returns cost | Users with both, no `service:update` |
| F | `serviceActions.ts` `validateServiceCurrencyPrices` :1717 | No permission check. Returns names of services missing a price. No callers found. | Portal users and any internal user, given service ids |

C to E matter because `service:read` is a default grant for Technician, Dispatcher, Finance, Manager and Project
Manager. Only Admin gets `service:update`, which the permission catalog describes as "change prices and see costs"
(`server/migrations/utils/permissions/catalog.cjs:302-303`).

A is the most serious. Both exports are already pinned as known gaps in
`server/src/test/unit/product/support/knownCommercialReads.ts:46-47`.

### Callers of `getServices`

| Source | Callers | Fields that matter |
| --- | --- | --- |
| billing | `ProductsManager`, `ServiceCatalogManager`, `DefaultTimeEntryServiceSettings`, `ServiceSelectionDialog`, `useContractLinePresetSelection`, `FixedContractLine{,Preset}ServicesList`, `GenericContractLineServicesList`, `{Hourly,Usage}ContractLinePresetServicesList`, `GenerateTab`, `DraftInvoiceAdjustmentsCard`, `GrantHourBlockDialog`, `SellHourBlockDialog`, `PhaseRateOverridesEditor`, `server/src/app/msp/billing/page.tsx` | Rates and prices; already receive masked cost |
| billing | `server/src/app/msp/inventory/sales-orders/page.tsx` | Name, SKU, category, `default_rate`; no cost |
| integrations | QBO, Xero, CSV, Xero CSV and QuickBooks Desktop mapping modules | Option lists |
| projects | `serviceOptions.ts`, `PhaseQuickAdd`, `ProjectPhases`, `TemplateTaskForm` | Picker options |
| scheduling | `AvailabilitySettings` | Picker options; refusal already becomes `null` |
| clients | `ClientDefaultTimeEntryServiceSettings`, `clientBillingSetupBundleActions` | Picker options |

A search of the project, scheduling and integration components found cost used only in `ProjectMaterialsDrawer`, which
gets it from the project picker (A), not from `getServices`.

### Is a minimal projection needed for users without `service:read`?

**No, not in this change.**

- Standard PSA MSP roles hold `service:read` by default, and an earlier migration added it to existing custom MSP roles.
- For users who are refused, `loadServiceOptions` returns an empty list and `AvailabilitySettings` handles `null`.
- An id-and-name list would weaken the rule that the catalog is closed to seat technicians and portal users.

If a role later needs to pick a service without seeing rates, add a separate action returning only `service_id` and
`service_name`. It must be internal-only and have its own permission decision. Do not loosen `getServices`.

## 2. Authorization mechanism

Two server-side checks, both in `packages/auth/src/lib/commercialAccess.ts`:

1. **Read gate (exists).** `hasCommercialReadPermission(user)` requires `user_type === 'internal'` and `service:read`
   or `billing:read`. The user-type check matters: a portal Admin holds a portal-scoped `billing:read`.
2. **Cost gate (new shared helper).** Move billing's private `maskCatalogCost` here and add
   `canViewCatalogCost(user, conn?)`, which requires an internal user with `service:update`.

Rules for every catalog read action:

- Run the read gate before any catalog or price query.
- Without the cost gate, return `cost: null` and `cost_currency: null`. Keep the keys so types do not change.
- Rates, current prices and scheduled prices stay visible to commercial readers. They are prices, not costs.
- Mask in the action, not in shared queries or models, which internal jobs also use.

The finding suggested `service:read` only. This plan keeps the existing `service:read` **or** `billing:read` rule, since
billing screens rely on it.

## 3. Implementation steps

1. **`packages/auth/src/lib/commercialAccess.ts`**: add `canViewCatalogCost` and `maskCatalogCost`, with unit tests.
2. **`packages/projects/src/actions/materialCatalogActions.ts`** (A): keep the seat check first so its error is unchanged.
   Then, without commercial read, return `{ items: [], totalCount: 0 }` or `[]`, as the ticket versions do. Mask picker cost.
3. **`packages/billing/src/actions/serviceActions.ts`** (B, F): add the read gate to `getServiceCatalogCostInfo` and
   `validateServiceCurrencyPrices`, returning `permissionError`. Use the shared helpers in place of the private mask.
   `useProductCatalogRates` already handles a permission error; widen the action's return type.
4. **`packages/{projects,scheduling,integrations}/src/actions/serviceCatalogActions.ts`** (C): mask the returned rows.
5. **`packages/clients/src/lib/billingHelpers.ts`** (D): mask in `getServicesAsync`; leave the shared query unchanged.
6. **`packages/tickets/src/actions/materialCatalogActions.ts`** (E): mask picker cost; leave the read gate unchanged.
7. **Coverage pins**: delete the two project entries from `knownCommercialReads.ts` and `permissionCoveragePinned.ts`.
   The contract test should require this once the gate exists. Add no pins.

Steps 2 and 3 close access by unprivileged users, so do them first after the helper. All steps fit in one PR.

## 4. Non-goals

- Changing billing `getServices`: its gate, filters, sorting or price selection.
- New permissions, role grants or migrations.
- Merging the duplicate `getServices` actions or the repeated search query.
- `catalog_unit_cost` on saved materials (`packages/inventory/src/lib/materials.ts:235`). It exposes cost through
  material lists, not catalog reads. **Recommend a follow-up card.**
- REST product and service endpoints, which select cost in `ProductCatalogService` and `ServiceCatalogService`. Masking
  would change a public API. **Recommend a follow-up card**; their authorization was not reviewed here.
- `checkProductCanBeDeleted`, which returns usage counts and is already pinned for separate work.

## 5. Risks and compatibility

| Risk | Handling |
| --- | --- |
| Technicians and project managers stop seeing "Catalog unit cost" in the ticket and project material forms | Intended, and visible to users: call it out in review and release notes. Both forms already handle a null cost. |
| A custom role with project access but no commercial read gets an empty product picker | Matches ticket behavior. An administrator can grant `service:read`. |
| Tests that mock `commercialAccess` with a fixed set of exports fail when billing imports the new helpers | Update those mocks, including `serviceActions.siblingAuthz`, `.pickerAuthz` and `.pickerLabel`. |
| Extra permission lookup per call | One per action, never per row. |
| Masked cost saved back as null | `updateService` requires `service:update`, so anyone able to save sees real cost. |

Rollback is a code revert; there is no data change.

## 6. Tests

Each new denial or masking test must fail on the current code. Record that failing run as evidence.

### Unit

| File | Cases |
| --- | --- |
| New `packages/auth/src/lib/commercialAccess.test.ts` | Portal user refused for read and cost **even when `hasPermission` returns true**; internal user with no grants refused; `billing:read` alone reads but sees no cost; `service:update` sees cost; mask keeps every other field |
| `packages/projects/src/actions/materialCatalogActions.test.ts` | Portal user and unprivileged internal user: empty result and **neither query helper called**; reader: rows with null cost; updater: real cost; seat technician: existing error unchanged |
| `packages/billing/tests/serviceActions.siblingAuthz.test.ts` | Add `getServiceCatalogCostInfo` and `validateServiceCurrencyPrices` to the denied table; keep all `getServices` cases |
| `packages/tickets/src/actions/materialCatalogActions.authorization.test.ts` | `service:read` + `inventory:read` without `service:update`: null cost; with it: real cost |
| `server/src/test/unit/product/permissionCoverage.contract.test.ts` | Passes with the two pins removed |

### Integration (real Postgres, real roles)

Extend `server/src/test/integration/coManagedSeatCommercialLookups.db.test.ts`. It already covers all five `getServices`
entry points for `seat` and `portal`. Seed the service with a non-null cost (for example 7000 USD), then check:

| Person | Expected |
| --- | --- |
| `portal` (client Admin with portal `billing:read`) | Negative control: every entry point refused or empty, including both project material lookups and `getServiceCatalogCostInfo`; no rate, price or cost in the serialized result |
| New `unprivileged` (internal, role without `service:read` or `billing:read`) | Negative control: same as `portal`. Create the role **after** the test that runs the grant migration, or it will be given `service:read` |
| `seat` | Still refused with the existing error |
| `technician` (`service:read`) | Rows and rates returned; `cost` and `cost_currency` null from every entry point |
| `admin` (`service:update`) | Rows, rates and the real cost, proving the mask is not unconditional |

For the original finding, call billing `getServices(1, 999, { item_kind: 'any' })` as `portal` and `unprivileged`, and
assert `permissionError` with no `services` key.

### Evidence status

On this revision, `serviceActions.siblingAuthz` and `serviceActions.pickerAuthz` pass (15 tests). The DB suite was read
but not run. The open gaps were found by reading code and have not been reproduced at runtime.

## Decision for review

Recommended: keep this card open for A to F, since they are the same exposure through sibling actions. The alternative
is to close it as already fixed by `5cc3d9a3c1` and PR #4785, and move A to F to a new card.
