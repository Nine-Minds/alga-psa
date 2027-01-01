# Asset edit page: ask before discarding unsaved changes

Ticket: alga-2027-0003965. Line numbers are at `13fa14f6a0`, which contains PR #4856 (merge `d028a2fb6a`).

## Goal

On `/msp/assets/[asset_id]/edit`, leaving with unsaved edits asks first: keep editing, or discard and go.
With no edits, or after a save, leaving is immediate. Destinations from PR #4856 do not change.

## Root cause

Two things are missing, and either one alone leaves the bug in place.

1. **No provider on the page.** `server/src/app/msp/assets/[asset_id]/edit/page.tsx:30-36` renders the form without an
   `UnsavedChangesProvider`, and no parent layout mounts one. In `AssetForm.tsx:1557-1564` the context is
   therefore `null` and Back calls `router.push` directly.
2. **The form never registers.** `AssetForm.tsx` has no `useRegisterUnsavedChanges` call and no dirty state. Under a provider,
   `confirmNavigation` finds an empty set and runs the action (`UnsavedChangesContext.tsx:89-94`).

Cancel (`AssetForm.tsx:2117-2121`) never consults the guard, so it needs its own change.

## Changes

### 1. `server/src/app/msp/assets/[asset_id]/edit/page.tsx`

Wrap the `Suspense` block in `TranslatedUnsavedChangesProvider` from `@alga-psa/ui/context/UnsavedChangesContext`. It must be above
`AssetForm`, which reads the context itself. Do not put it in `AssetFormClient`: the detail-page drawer uses that too.
The dialog copy already exists in all 12 locale directories (`common:unsavedChangesGuard.*`), so no new strings.

The provider also covers, with no further code:

- in-app links, including the sidebar and the form's "New vendor" and "Manage client locations" links;
- reload and tab close, and the browser-history keyboard shortcuts outside text fields.

Its click listener stops the event before React sees it, so the sidebar's navigation watchdog
(`DefaultLayout.tsx:99-113`) is not armed while the question is open.

### 2. New `packages/assets/src/lib/assetFormSnapshot.ts`

A pure function that turns the editable state into a comparable string:

- form data, custom attributes, purchase cost and holder;
- `''`, `null` and `undefined` compare equal, and keys are sorted;
- purchase cost is compared in minor units (`parseMoneyToMinorUnits`);
- `requestable` falls back to the loaded asset's value, because form data only holds it once touched (`AssetForm.tsx:1907-1912`);
- a holder with an empty id equals no holder, whatever its kind, matching `applyAssetHolder`.

UI-only state (client filters, selected location option, pickers' option lists) is left out.

### 3. `packages/assets/src/components/AssetForm.tsx`

- **Baseline.** Set it from the same values `loadAsset` puts in the form (258-341). `dirty` is false while loading and after a load error.
- **Holder baseline.** Set it when the open checkout arrives (705-733). It loads separately and must not make the form dirty.
- **Automatic corrections.** Some effects change form data without the user:
  - a location that is no longer active is cleared (528-546);
  - an MSP-owned asset is moved to the tenant's own client, or its client is cleared (377-390, 402-415, 428-437);
  - the client change then clears the holder (736-740).

  If the form was clean before the correction, the baseline takes the same change. If it was dirty, the baseline stays.
- **Register** with `useRegisterUnsavedChanges('asset-edit-form', dirty)`.
- **Leave helper.** One `leave(action)` that uses `confirmNavigation` when there is a context. Back and Cancel both use it. Cancel keeps its
  three branches and order: `onCancel`, then the asset with `returnFilters`, then `router.back()`. `onCancel` stays unguarded here.
- **After a save.** As soon as `updateAsset` succeeds, and before the cache refresh is awaited, set the baseline to the submitted values.
  The holder baseline moves only when `applyAssetHolder` succeeds. If the holder is refused (1519-1531), the form stays open and dirty for the holder alone.
- A failed save leaves the baseline alone.

## Edge cases

| Case | Result |
| --- | --- |
| Value changed and changed back | Clean |
| Dialog answered "Keep editing" | Same page, edits intact; the next Back asks again |
| Save in flight and Back pressed | Asks; a finished save then navigates as today |
| No `returnFilters`, Cancel confirmed | `router.back()` once |
| Link with `target="_blank"` or an external link | Not intercepted |
| Mouse Back button, browser toolbar Back | **Not covered.** The shared guard does not handle `popstate` on any page |
| Menu entries that call `router.push` directly (profile, account, jobs) | **Not covered**, same shared limit |

## Regression tests

New `packages/assets/src/components/AssetForm.unsavedChanges.test.tsx`, using the **real** provider and dialog, with `next/navigation`
and the server actions mocked. The mocks in `AssetForm.returnFilters.test.tsx` are the starting point, but its `useRegisterUIComponent` mock must
return a function or the real dialog throws.

"Fails today" means the test fails without the fix.

| # | Test | Fails today |
| --- | --- | --- |
| 1 | Edit name, Back: dialog shown, no push | Yes |
| 2 | Then "Keep editing": no push, edited name still in the field | Yes |
| 3 | Then "Discard": one push to the filtered list, query unchanged | Yes |
| 4 | Edit, Cancel with `returnFilters`: dialog; discard goes to the asset with filters | Yes |
| 5 | Edit, Cancel without `returnFilters`: dialog; discard calls `router.back()` once | Yes |
| 6 | Edit, click an in-app link: dialog; discard pushes its href | Yes |
| 7 | Edit, `beforeunload` is prevented | Yes |
| 8 | Edit a select, a custom attribute, purchase cost, holder (one case each): Back asks | Yes |
| 9 | No edits: Back and Cancel leave at once, no dialog | No, guards against false prompts |
| 10 | Edit then restore the value: leaves at once | No, same |
| 11 | Inactive saved location cleared on load: leaves at once | No, same |
| 12 | MSP-owned asset moved to own client on load: leaves at once | No, same |
| 13 | Holder arrives after the asset: leaves at once | No, same |
| 14 | Save succeeds, then Back while the cache refresh is pending: no dialog | No, same |
| 15 | Save fails, then Back: dialog | Yes |
| 16 | Asset saved but holder refused, then Back: dialog | Yes |

Also:

- `assetFormSnapshot.test.ts` for the comparison rules.
- A page test that renders the edit page's element tree and finds the provider above the form. Without it, tests 1-8 pass even if the page forgets the provider.
- `AssetForm.returnFilters.test.tsx` must pass unchanged; it pins the PR #4856 destinations.

## Out of scope

Decided 2027-01-01: the edit drawer and the new asset page are follow-up work, not part of this change.

- **Edit drawer on the asset page.** It loses edits the same way. X, Escape and overlay clicks would be covered by one `useRegisterDismissGuard(dirty)` call in
  the form, but the footer Cancel, the side rail and the view select call `onFocusChange` directly (`AssetBentoLayout.tsx:280, 931, 943`) and would need guarding too.
- **New asset page** (`/msp/assets/new`). Same form, no provider. It also needs baseline handling for "Save and add another".

## Found during implementation

Not changed here: when the saved location is inactive and the client has other active locations, `location_id` is not cleared and is
still submitted on save (`stillExists` is read before the state updater runs).

## Verification

1. Run the new tests before the fix and confirm the "Yes" rows fail; run them after and confirm all pass.
2. Run the `packages/assets` tests, then typecheck `packages/assets` and `server`.
3. In the running app, on a committed build checked with `alga-workspace-source check`: filter the Assets list, open Edit from a row, change the name, then try Back, Cancel, a sidebar link and reload.
   Check both dialog answers, the clean case and the saved case, and that the list filters survive. Record the run.
