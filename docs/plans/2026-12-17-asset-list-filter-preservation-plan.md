> **Scope note:** the URL-state half of this plan (list state in the address, `BackNav` restore, SSR initial state) was superseded by main's #5187 (`useListController`, `recordHref`, `listAddress`, `ASSET_LIST_PARAMS`). This PR now only adds `returnFilters` through the detail, edit, drawer and delete flows (`packages/assets/src/lib/returnFilters.ts`) and the GUID guard on the `clientId`/`groupId` params. Sections below that describe `assetListUrlState`, `initialListState` or `restoreReturnFilters` are historical.

# 2026-12-17 — Preserve Assets list filters across detail/edit navigation

Card: 766f6eac-7476-41ac-875f-557172bca5f0 — "Assets list: preserve active filters across detail and edit navigation"
Branch: `codex/seattle-766f6eac-7476-41ac-875f-557172bca5f0` (worktree `/home/alga/alga-psa`)

## Goal and acceptance

A technician filters `/msp/assets`, opens or edits an asset, saves or cancels, and **Back to Assets**
returns to `/msp/assets` with every active filter restored and applied — the same round-trip Tickets
already provides via `returnFilters`.

Acceptance (from the card description):

- Applying filters (client, status, type, agent status, RMM-managed, search, plus the other live list
  filters: group, ownership, in-custody, audit, checkout holder/overdue/acceptance, sort, page/pageSize)
  reflects them in the `/msp/assets` URL.
- Opening an asset through row click, asset name, or row-menu View/Edit carries `returnFilters` into
  `/msp/assets/[id]` or `/msp/assets/[id]/edit`.
- Saving or cancelling an edit keeps `returnFilters` on the resulting detail URL.
- **Back to Assets** from detail or edit restores the filtered list.
- Saved views on Assets keep loading, saving, and updating cleanly with URL-owned filter state.
- Tickets `returnFilters` behavior stays intact.

## Key files observed on the branch

- `packages/assets/src/components/AssetDashboardClient.tsx` — all list filter state in React `useState`
  (includes `sourceId`, `groupFilter`, `ownershipFilter`, `inCustodyFilter`, `auditFilter`, plus
  checkout-gated `holderKindFilter`, `overdueFilter`, `acceptanceFilter`); `getAssetListParams`
  (around line 530); `openAssetRecordPage` (365–376), row-menu navigation (~1476–1490), row click
  (~2229); `useListViews` call (~1609) without `ownsUrl`.
- `packages/assets/src/components/AssetForm.tsx` — edit save pushes `/msp/assets/${assetId}`
  (line ~1534); Cancel calls `onCancel` or `router.back()` (~2103); create path unaffected.
- `packages/assets/src/components/AssetFormClient.tsx` — wrapper for the edit page.
- `server/src/app/msp/assets/page.tsx` — renders `MspAssetDashboardClient initialAssets={assets}`
  from `listAssets({})`; does not read `searchParams`.
- `server/src/app/msp/assets/[asset_id]/page.tsx` and `.../edit/page.tsx` — detail/edit routes.
- `packages/assets/src/components/AssetDetailHeader.tsx` — `BackNav href="/msp/assets"` (~174),
  edit action pushes `/msp/assets/${id}/edit` (~284), delete pushes `/msp/assets` (~152).
- `packages/assets/src/components/AssetDetails.tsx` — Edit `<Link href={/msp/assets/${id}/edit}>`.
- `packages/assets/src/components/AssetDetailDrawerClient.tsx` — opens record page at `/msp/assets/${id}`.
- `packages/ui/src/components/BackNav.tsx` — hardcodes `href === '/msp/tickets'` for `returnFilters`.
- `packages/list-views/src/hooks/useListViews.ts` — supports `ownsUrl` and `urlHasExplicitState`
  (Tickets and Projects use it); Assets currently leaves `ownsUrl` off.
- `packages/tickets/src/lib/ticketFilterUtils.ts`, `TicketingDashboardContainer.tsx` — reference
  pattern for encoded filter query + URL ownership (`updateURLWithFilters`, `ownsUrl: true`).
- `packages/list-views/src/lib/definitions/assets.ts` — saved Assets views persist only `statuses`,
  `types`, `clientIds`, `agentStatuses`, `rmmManaged`; search and the other filters are URL state,
  not saved-view state.

Note: the branch is newer than local main and already includes checkout filters
(`holderKindFilter`, `overdueFilter`, `acceptanceFilter`) and `sourceId`; the URL schema must include
them or they will be lost on Back to Assets.

## Design

### 1. One shared Assets list-URL module — `packages/assets/src/lib/assetListFilters.ts`

Pure, React-free, unit-testable module that is the single source of truth for the Assets list query
state and its URL serialization.

- `AssetListUrlState`: search (`search`), sourceId (`sourceId`), `statuses: string[]`, `types:
  string[]`, `clientIds: string[]`, `agentStatuses: string[]`, `rmmManaged: string[]`, `group`,
  `ownership`, `inCustody`, `audit`, `holderKind`, `overdue`, `acceptance`, `sortBy`, `sortDirection`,
  `pageSize`, `page`. Include the server-deliverable defaults (`created_at`, `desc`, 10, page 1) so
  "active/default" comparisons are deterministic.
- `encodeAssetListFilters(state): URLSearchParams`: writes only non-default, non-empty values;
  comma-joins array fields in stable order; stable parameter order; omits `view` (the list-view hook
  owns the `view` param and callers add it in the same single write).
- `parseAssetListFilters(input: URLSearchParams | string | Record<string, ...>): AssetListUrlState`:
  starts from defaults, accepts comma-joined arrays and repeated params, validates enum values
  (ownership/inCustody/audit/sortDirection/holderKind/overdue/acceptance) and positive integers
  (page/pageSize), ignores unknown/invalid values rather than throwing. Lenient on deleted client IDs
  (existing missing-client label/view handling stays authoritative).
- `hasExplicitAssetListState(input): boolean`: true when any list filter/sort/page param is present;
  used for `useListViews.urlHasExplicitState` so a shared/default view never overrides a pasted link.
- `buildAssetQueryParams(state, overrides?): AssetQueryParams`: extract the existing mapping from
  `AssetDashboardClient.getAssetListParams` (first-value `status`/`client_id`/`agent_status` while
  preserving the UI's array state; `rmmManaged` boolean mapping; `audit` stale90→`not_audited_days`;
  checkout filters only when `checkoutEnabled`, etc.). Server page and client both call this so SSR
  and client fetch cannot drift.
- Navigation helpers: `assetDetailHref(assetId, { edit?, returnFilters? })` and
  `encodeReturnFilters(params)` / `decodeReturnFilters(value)`: build
  `/msp/assets/${id}[/edit]?returnFilters=<encodeURIComponent(query)>` exactly once (single
  encode/decode boundary; tested). `readReturnFiltersFromSearch(search)` helper for detail/edit.

### 2. Mirror list state into the URL and seed from it

- `server/src/app/msp/assets/page.tsx`: add `searchParams: Promise<Record<string, string | string[] |
  undefined>>` to the page props, parse with `parseAssetListFilters`, and call
  `listAssets(buildAssetQueryParams(state, { page: state.page, limit: state.pageSize }))`. Pass
  `initialAssets` and `initialListState={state}` through `MspAssetDashboardClient` to
  `AssetDashboardClient`. This makes reload, share links, and Back to Assets render filtered on the
  server with no unfiltered flash.
- `AssetDashboardClient.tsx`:
  - Initialize all list filter/sort/page/pageSize/search state from `initialListState` (including
    `debouncedSearchTerm` seeded from initial `search`), keeping component defaults as the fallback
    when no state prop is supplied (existing tests/mounts).
  - Track the initial query key so the mount fetch effect doesn't fire an unnecessary duplicate fetch
    or overwrite SSR assets with the same query; later state changes fetch as today.
  - Add a single URL writer (`updateAssetsUrl`) that builds `encodeAssetListFilters(liveState)`,
    preserves the current `?view=` param, and calls `window.history.replaceState(null, '', newUrl)`
    (no `router.push`/refresh). Call it when filters/page/sort/pageSize/search change, preferably
    from one effect on the same values used by the fetch key (search uses the debounced value).
    Do not write on mount when the URL already equals the encoded state.
  - Listen to `popstate`/`pageshow` (`event.persisted`) to parse `window.location.search` and apply
    the state back into React (then fetch); clean up listeners on unmount (Tickets pattern).
  - `clearFilters` resets all filters/search and clears the `view` param (Default view), writes the
    clean URL, and leaves non-filter page/pageSize/sort defaults.
  - `useListViews`: pass `ownsUrl: true`, `urlHasExplicitState:
    hasExplicitAssetListState(initial/current URL)`. Change `handleListViewApply(next, meta)` to
    accept `meta.viewId` and write filters + `view` in one history write (like Tickets) before/with
    state apply; add `view` from `meta.viewId` on save/apply. With `ownsUrl: true` the hook no longer
    calls `writeViewParam`, eliminating the two-writer race.
- Navigation calls in `AssetDashboardClient`: build `const returnFilters =
  encodeAssetListFilters(currentState).toString()` and use `assetDetailHref(assetId, { returnFilters })`
  for `openAssetRecordPage` (both same-tab `window.location.assign` and `newTab` `window.open`),
  row-menu View and Edit entries, and row click. Keep drawer opening as-is (no route change).

### 3. Carry `returnFilters` through detail and edit

- `BackNav` (`packages/ui/src/components/BackNav.tsx`): replace the hardcoded
  `href === '/msp/tickets'` route check with an explicit opt-in prop
  `restoreReturnFilters?: boolean`. When true and `searchParams.get('returnFilters')` is present,
  decode once and append the query string to `href` (joining with `&` if `href` already has a query,
  skipping empty decoded values). Keep the unsaved-changes confirmation path unchanged. Update the
  TicketDetails `<BackNav href={ticketsListHref}>` call site to pass `restoreReturnFilters` (grep shows
  it is the only `href="/msp/tickets"` BackNav call site) so Tickets behavior is preserved by explicit
  contract rather than a magic path; keep existing ticket tests passing.
- `AssetDetailHeader.tsx`: pass `restoreReturnFilters` on `<BackNav href="/msp/assets">`. Use the
  current detail URL's `returnFilters` for:
  - Edit action / Edit Link targets → `/msp/assets/${id}/edit?returnFilters=...`;
  - Delete success redirect → `assetDetailHref`/list href with `returnFilters` so deleting from a
    filtered detail also returns to the filtered list (low-cost consistency).
- `AssetDetails.tsx`: Edit `<Link>` carries current `returnFilters` on `/msp/assets/${id}/edit`.
- `AssetDetailDrawerClient.tsx`: open-record navigation preserves current `returnFilters` if present.
- `server/src/app/msp/assets/[asset_id]/edit/page.tsx`: read `searchParams`, extract the raw
  `returnFilters` string (string-only, first value), pass it through `AssetFormClient` to `AssetForm`
  (avoids adding another Suspense-sensitive `useSearchParams` call). `AssetFormClient` adds optional
  `returnFilters?: string` prop and forwards it.
- `AssetForm.tsx`:
  - On successful edit save (`router.push(\`/msp/assets/${assetId}\`)` around line 1534), append
    `?returnFilters=...` when present (single encode boundary). Create mode stays `/msp/assets/${id}`
    without returnFilters.
  - Cancel: if `onCancel` is supplied (drawer) keep `onCancel()`; otherwise if `returnFilters` is
    present and not create mode, push the detail href with `returnFilters` intact instead of
    `router.back()` (deterministic from a deep-linked edit page too); otherwise keep `router.back()`.
  - No change to form fields, validation, cache invalidation, or save behavior.

### 4. Tests / verification

- Unit tests for `assetListFilters`: encode/parse round-trip including every field, arrays, default
  omission, invalid enum/number values ignored, stable ordering, `returnFilters` encode/decode once
  round-trip, `buildAssetQueryParams` mapping including checkout-enabled gating.
- `BackNav` tests: `restoreReturnFilters` restores query for `/msp/tickets` and `/msp/assets`, leaves
  href untouched when false or when no `returnFilters`, handles existing query and empty filters;
  TicketDetails still passes the prop.
- `AssetDashboardClient` contract tests: filter change writes a single `replaceState` URL with all
  values; `?view=` preserved; explicit URL filters prevent default view override; row click /
  `openAssetRecordPage` / row-menu View & Edit produce `/msp/assets/[id][/edit]?returnFilters=...`;
  `ownsUrl: true` yields one write on view apply; popstate restores state.
- `AssetForm` tests: edit save and cancel preserve `returnFilters`; create flow unchanged; drawer
  `onCancel`/`onSaved` behavior unchanged.
- Run the repo's relevant vitest/jest targets and the work scenario/type checks as the step's exit
  criteria require; use the test login only if a live app check is needed.

### 5. Deliberately not doing

- Clients and Contacts URL mirroring (card's open question): follow a follow-up card after this
  shared mechanism lands and is proven on Assets.
- Changing multi-select filtering semantics / REST totals (separate unstarted card "Asset list
  filters: multi-select drops values and REST totals ignore filters"): keep UI array state serialized
  as arrays and preserve existing API mapping so the later fix only changes the server query mapping.
- Extending saved-view schemas to store non-view filters (group/ownership/audit/checkout/search).
- Restyling the Assets filters UI, changing bulk/print/drawer behavior, or introducing a new
  routing/state library.

### 6. Risks / watch items

- **Two URL writers**: `useListViews` without `ownsUrl` races Next's history actions. Use `ownsUrl:
  true` and one `updateAssetsUrl(path, viewId)` write for both filter edits and view apply; assert
  in tests.
- **SSR hydration/initial flash**: seed from server-parsed `initialListState`; never read
  `window.location` during render; skip duplicate initial fetch only when query key matches.
- **Double encoding** of `returnFilters` (it is itself a query string): encode exactly once when
  building detail/edit hrefs, decode exactly once in `BackNav`/form and parse via `URLSearchParams`.
- **Branch extras**: keep `sourceId` and checkout filters in the URL schema; when `checkoutEnabled`
  is off, do not emit checkout params and ignore them on parse so URLs are stable for tenants
  without the flag.
- **Deleted/invalid client IDs**: parse leniently; existing saved-view client validation and
  missing-label behavior stay as-is; filtered API result may legitimately be empty.
- **Long URLs with many clients**: comma-joined IDs are compact and match existing API conventions;
  no extra server storage needed.
