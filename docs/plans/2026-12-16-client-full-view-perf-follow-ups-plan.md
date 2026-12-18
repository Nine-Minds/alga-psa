# Client Full View Perf: Verification & Follow-ups Plan

- **Card:** `d60537b2-6fef-4c35-831c-d54c20bd94a2` ("Client full view perf: verify + follow-ups")
- **PSA Ticket:** `alga-2026-0003624` (`af3a41d0-e448-4e8f-84b7-b3d98c35fd95`, Nine Minds LLC)
- **Card Branch (current checkout):** `codex/seattle-d60537b2-6fef-4c35-831c-d54c20bd94a2` (cut from `origin/main` at `34f2dd8f6c`)
- **Prior Perf Branch:** `origin/env/env-qilyael62u` (`d4e383cdae`), containing two unmerged commits on top of `33ce4fc808` (2026-12-01):
  - `2a49be7813` — `perf(clients): cut client full-view requests, payload and first-paint cost` (190 files, +4161 / -1460)
  - `d4e383cdae` — `perf(clients): make client page skeleton mirror the bento layout` (`server/src/app/msp/clients/[id]/loading.tsx`)
- **Baseline Reference Client (on `qa1`):** `/msp/clients/16371388-4fb1-4c3c-bfc6-f5fb27522c9f`
- **Target Gains Already Achieved on `env/env-qilyael62u`:** landing POSTs 46 (99 KB) → 7 (13.7 KB); scripts 2820 → 1091 KB; fonts 1273 → 384 KB; zero RSC refetch on focus-tab clicks; Billing focus 19 → 2–5 POSTs; bento skeleton matching `ClientCommandCenter`.

---

## Step 0 — Mandatory Prerequisite: Reconcile `origin/env/env-qilyael62u` onto This Branch

Inspecting this checkout revealed a critical branch divergence: `codex/seattle-d60537b2-6fef-4c35-831c-d54c20bd94a2` was cut from `origin/main` (`34f2dd8f6c`, 2026-12-16) and **does not contain `2a49be7813` or `d4e383cdae`**. Meanwhile, `origin/main` independently landed `xo/clients-contacts-latency-9dbe277d` and other commits across 66 overlapping files since `33ce4fc808`.

Before running verification or follow-up work on this branch, the Draft Implementation agent must bring `2a49be7813` and `d4e383cdae` onto `codex/seattle-d60537b2-6fef-4c35-831c-d54c20bd94a2` (`git fetch origin env/env-qilyael62u && git cherry-pick 2a49be7813 d4e383cdae`, or merge) using these **exact conflict-resolution rules**:

1. **`server/src/lib/loadDirectoryShell.ts` — keep `main`'s richer implementation.** `main` ALREADY added the four shell seeds (`userAvatar`, `callLinkState`, `themePreference`, `coManagedPurchase`), `licenseStatus`, single-auth `resolveCurrentUserGrants(SIDEBAR_PERMISSION_KEYS)`, trimmed `INBOX_SEED_FIELDS`, and trimmed `platformNotices`. Do not regress this file to `2a49be7813`'s older version.
2. **`server/src/app/msp/layout.tsx` — combine both.** Keep `main`'s `getRenderHierarchicalLocale()`, `getRenderTenantTheme()`, `isSelfHostLicensingForRender()`, parallel `generateMetadata()`, and `dateFormatRequest` started alongside `getCurrentProductPrincipal()`, **and** bring in `2a49be7813`'s:
   - `isMspShellSeedRoute(pathname)` (replacing `isDirectoryListRoute(pathname)` at line 176 so `/msp/clients/[id]` and all `/msp/*` routes receive `directoryShell`)
   - `ALGA_SERVER_TIMING=1` `timed()` helper
3. **`server/src/app/layout.tsx` — combine both.** Keep `main`'s `getRenderTenantTheme`, `resolveRootFeatureFlagBootstrap`, and overlapped `localeRequest` started before `getCurrentTenant()`, **and** bring in `2a49be7813`'s:
   - Removal of root-level `import 'reactflow/dist/style.css'` and `import 'react-big-calendar/lib/css/react-big-calendar.css'`
   - Single-face upright `next/font/local` `InterVariable.woff2` + lazy `<style id="inter-italic-face">` pointing to `/fonts/InterVariable-Italic.woff2`
4. **`server/src/app/msp/clients/[id]/page.tsx` — combine both.** Bring in `2a49be7813`'s landing-only prefetch + streamed `initialPulse` / `initialTimeline` / `initialSoftware` promises + `ALGA_SERVER_TIMING=1`, **and** preserve `main`'s `currentUserCanSubmitOnBehalf()` / `submitServiceRequestHref` prop (`server/src/lib/service-requests/mspSubmitAccess.ts`, `buildMspSubmitServiceRequestHref`).
5. **`packages/clients/src/components/contacts/QuickAddContact.tsx` — combine both.** Keep `main`'s `getContactFormContext()` (`fixedClient` / `canCreateClient`) alongside `2a49be7813`'s `getQuickAddContactBootstrap()` (and then fold `formContext` into the bootstrap action in W4).
6. **`packages/ui/src/hooks/useAppTheme.tsx` & `server/src/components/providers/ThemeBridge.tsx` — keep `main`'s `useAppTheme(seed)`** (which already fixes the save-on-mount bug AND consumes `directoryShell.themePreference`), and verify `ThemeBridge.tsx` keeps `showBeforeMount` covering `/msp/clients/[id]` or `isMspShellSeedRoute` so first paint isn't hidden behind `visibility: hidden`.
7. **`packages/clients/src/components/clients/ClientDetails.tsx` — combine both.** Preserve `main`'s header toolbar/name-editing fixes (`8c7d04dd57`, `ee7b93b93e`, `7da625d0e0`, `c81bc257c5`, `ab2aada8e2`) and `submitServiceRequestHref` prop, while bringing in `2a49be7813`'s `next/dynamic` tabs/dialogs, `useHasOpened`, `history.replaceState` focus-tab switching, and initial probe/tile props.
8. **Locale JSONs (`server/public/locales/*/msp/{core,integrations}.json`, `common.json`)** — keep the union of keys from `main` and `2a49be7813`; never drop keys added on `main` since `33ce4fc808`.

**Acceptance Criteria (Step 0):**
- `git log` on `codex/seattle-d60537b2-6fef-4c35-831c-d54c20bd94a2` includes `2a49be7813` + `d4e383cdae` cleanly on top of `34f2dd8f6c`.
- `server/src/app/msp/clients/[id]/loading.tsx`, `packages/clients/src/actions/clientBillingSetupBundleActions.ts`, `packages/clients/src/actions/contactBootstrapActions.ts`, `packages/clients/src/lib/clientContractLineSettingsClient.ts`, `packages/msp-composition/src/lazy.tsx`, and `packages/msp-composition/src/lazyClients.tsx` are present and compile cleanly (`npx tsc --noEmit`).
- Prod rebuild on the card stack (`~/.local/bin/alga-workspace-source server-rebuild --dirty --wait`) succeeds and `/api/readyz` returns 200.

---

## Phase 1 — Verification Checklist (Execute Before Starting Follow-ups)

### V1. `qa1` Build Freshness + Bento Skeleton & Landing Visual Check
- **Commands / Targets:**
  - Run `alga-dev env server-status --name=qa1` and confirm `stale: false` (Wait for the in-flight `--dirty=true` rebuild to complete if still building).
  - Verify against `qa1` (`/msp/clients/16371388-4fb1-4c3c-bfc6-f5fb27522c9f`) and the local card stack (`http://100.80.22.42:3000/msp/clients/<id>`).
- **Files:** `server/src/app/msp/clients/[id]/loading.tsx`, `packages/clients/src/components/clients/command-center/ClientCommandCenter.tsx`.
- **Checks:**
  - Throttle network / perform a hard navigation to `/msp/clients/<id>` and confirm `#client-details-loading` renders the identity line, 6 quick-link pills, 6-column bento tile grid (`SPAN_FULL`, `SPAN_HERO`, `SPAN_HALF`, `SPAN_THIRD`), and right-hand timeline rail without a legacy tab bar.
  - Confirm no layout shift (CLS) when `ClientCommandCenter` hydrates and streamed `Pulse` / `Timeline` / `Software` tiles settle.
  - Confirm landing POST count, payload size, script size, and font size match or improve on the `2a49be7813` baseline.
- **Acceptance Criteria:** `qa1` reports `stale: false`; skeleton visually mirrors the bento mosaic with no tab bar or jump on settle; landing renders with zero console/page errors.

### V2. Invoice & Quote Template Preview `Inter` Font Resolution
- **Context:** `2a49be7813` removed the colliding plain `@font-face { font-family: 'Inter'; src: url('/fonts/Inter-VariableFont_opsz,wght.ttf') }` from `server/src/app/pdf-template-fonts.css` because in prod builds `next/font` emits unhashed family name `"inter"`, causing Chrome to download the 457 KB TTF on every page. In dev builds, `next/font` may emit a hashed family name (`__Inter_...`), in which case plain `'Inter'` inside document-template preview CSS could fall back to a system font.
- **Files:** `server/src/app/pdf-template-fonts.css`, `server/src/app/layout.tsx`, `server/src/app/font-overrides.css`, `packages/billing/src/lib/pdf-fonts/` (reference only).
- **Checks:**
  - Open an invoice template preview and a quote template preview (Billing → Document Templates / Invoice & Quote preview) in **prod mode** (`server-mode prod`), inspect `document.fonts` and computed `font-family` on preview text, and verify it renders in self-hosted `Inter` (not system sans-serif) and does **not** fetch `/fonts/Inter-VariableFont_opsz,wght.ttf` on `/msp/clients/<id>`.
  - Repeat the preview check in **dev mode** (`server-mode dev`).
  - **Remediation if dev falls back:** Inject `font-family: var(--font-inter), 'Inter', sans-serif` inside the template preview wrapper container (or scope an `@font-face` only inside the document-template preview component/route CSS rather than root `pdf-template-fonts.css`) so prod keeps zero extra font download while dev preview still renders Inter.
- **Acceptance Criteria:** Both invoice and quote template previews render in `Inter` in prod (and dev, with scoped fallback if needed); `/msp/clients/<id>` never downloads `Inter-VariableFont_opsz,wght.ttf`.

### V3. Unconfirmed Visual Surfaces Affected by `2a49be7813`
- **Contact Quick View:**
  - **Files:** `packages/clients/src/components/contacts/bento/useContactQuickViewDrawer.tsx` (now lazy-loads `ContactQuickView` and dropped `ContactQuickViewWithDocuments`), `packages/clients/src/components/contacts/bento/ContactQuickView.tsx`.
  - **Check:** From `/msp/clients/<id>` (People tile / Contacts focus tab) and `/msp/contacts`, open a contact quick view drawer. Verify contact details, client name, notes, and contact documents still render and upload cleanly without console errors.
- **`/msp/schedule`:**
  - **Files:** `server/src/app/layout.tsx` (removed root `react-big-calendar/lib/css/react-big-calendar.css`), `packages/scheduling/src/components/schedule/DynamicBigCalendar.tsx` (imports it), `packages/scheduling/src/components/technician-dispatch/WeeklyTechnicianScheduleGrid.tsx` (imports it), `server/src/app/globals.css` (dark overrides at line 3065).
  - **Check:** Navigate to `/msp/schedule` (day/week/month views + drag-and-drop + technician dispatch view) in light and dark mode. Confirm calendar grid, time slots, event blocks, and toolbar render with full `react-big-calendar` styling. If any schedule route renders calendar markup before `DynamicBigCalendar` mounts, add the CSS import to `server/src/app/msp/schedule/layout.tsx` (or `SchedulePage.tsx`).
- **`/msp/workflow-editor` (and Settings → Org Chart):**
  - **Files:** `server/src/app/layout.tsx` (removed root `reactflow/dist/style.css`), `ee/server/src/components/workflow-graph/WorkflowGraph.tsx` (line 22), `ee/server/src/components/flow/DnDFlow.tsx` (line 23), `server/src/components/settings/general/org-chart/OrgChartFlow.tsx` (line 14).
  - **Check:** Open `/msp/workflow-editor` (list + existing workflow + `/msp/workflow-editor/new`) and Settings → Organization Chart. Verify nodes, edges, handles, controls, minimap, and selection styling render properly in light and dark mode.
- **Acceptance Criteria:** All three surfaces (plus Org Chart) pass visual check in both light and dark mode with no missing styles or broken interactions.

### V4. Resolve Known Test Issues & Fill Missing Coverage from `2a49be7813`
1. **Server Vitest `.vite-temp` check:**
   - Verified on this Seattle host: `server/node_modules` is `alga:alga` (`0755`), so `server/node_modules/.vite-temp` is writable here. Confirm `npm --prefix server run test -- src/test/unit/loadDirectoryShell.seeds.test.ts` runs cleanly. If running in a read-only sandbox container, pass `--cache.dir=/tmp/vitest-cache` or set `VITE_CACHE_DIR=/tmp/vite-cache`.
2. **Fix `UserActivitiesDashboard` unresolved `@alga-psa/core/capability`:**
   - **Root cause verified:** `packages/user-activities/vitest.config.ts` maps `@alga-psa/core/i18n/(.*)` to `../core/src/lib/i18n/$1` and then falls through to generic `@alga-psa/([^/]+)/(.*)` → `../$1/src/$2`. Because `@alga-psa/core/capability` actually lives at `packages/core/src/lib/capability.ts` (see `packages/core/package.json`), Vitest looks for `packages/core/src/capability` and fails.
   - **Fix:** In `packages/user-activities/vitest.config.ts`, add explicit aliases before the generic fallback:
     - `{ find: /^@alga-psa\/core\/capability$/, replacement: path.resolve(__dirname, '../core/src/lib/capability.ts') }`
     - `{ find: /^@alga-psa\/core\/capability\/keys$/, replacement: path.resolve(__dirname, '../core/src/lib/capabilityKeys.ts') }`
     - `{ find: /^@alga-psa\/core\/capability\/server$/, replacement: path.resolve(__dirname, '../core/src/capability/server.ts') }`
   - **Verify:** Run `npx vitest run` in `packages/user-activities` — all `UserActivitiesDashboard.{focus,hydration,filters}.test.tsx` tests pass.
3. **Fix `msp-composition` `MspClientCrossFeatureProvider.hourBlocksInjection.test.tsx`:**
   - **Root cause:** `packages/msp-composition/vitest.config.ts` resolves workspace packages via explicit aliases, and `2a49be7813` introduced `packages/msp-composition/src/lazyClients.tsx` (`next/dynamic` imports across `@alga-psa/billing`, `@alga-psa/tickets`, `@alga-psa/opportunities`, `@alga-psa/surveys`, `../assets/MspAssetAudits`, `../tickets/MspRecurringTickets`). Any unaliased subpath (e.g., `@alga-psa/documents/*`, `@alga-psa/projects/*`, `@alga-psa/core/*`, or `next/dynamic` CJS/ESM interop under jsdom) causes Vite transform/load failure before tests execute.
   - **Fix:** Run `npx vitest run src/clients/MspClientCrossFeatureProvider.hourBlocksInjection.test.tsx` in `packages/msp-composition`, add any missing source aliases in `packages/msp-composition/vitest.config.ts` (mirroring `packages/user-activities/vitest.config.ts`), and ensure `MspClientCrossFeatureProvider.hourBlocksInjection.test.tsx` passes cleanly.
4. **Add missing unit tests for `2a49be7813` lazy boundaries (including CE parity per `alga-psa-dev`):**
   - **EE `TaskForm` lazy loader + CE stub parity:** Add unit test for `ee/server/src/user-activities/workflowTasks.client.tsx` (asserting `renderWorkflowTaskForm` renders the loading fallback then resolves `TaskForm` asynchronously with props forwarded, and that no static barrel import from `@alga-psa/workflows/components` exists) AND a CE test verifying `packages/user-activities/src/client/workflow-tasks.tsx` remains inert and never imports `@alga-psa/workflows`.
   - **`AlgaDeskClientCrossFeatureProvider`:** Add `packages/msp-composition/src/clients/AlgaDeskClientCrossFeatureProvider.test.tsx` verifying the lazy-loaded callbacks (`renderQuickAddTicket`, `renderHourBlocksSection`, `renderClientTickets`, `renderContactTickets`, `renderRecurringTickets`) resolve asynchronously and forward props, while non-AlgaDesk slots remain no-ops (`renderNothing`).
   - **`CustodyEventPhotos` viewer:** Verify both `packages/msp-composition/src/assets/CustodyEventPhotos.test.tsx` and `server/src/test/unit/assets/custodyEventPhotosViewer.test.tsx` await the lazy `Documents` viewer (`await screen.findByText(...)`) after photo click so neither test flakes on `next/dynamic` resolution.

- **Acceptance Criteria (V4):** All four test suites (`user-activities`, `msp-composition`, new EE/CE `workflowTasks` + `AlgaDeskClientCrossFeatureProvider` tests, and `custodyEventPhotosViewer`) pass locally via Vitest.

---

## Phase 2 — Follow-up Work Groups (Implementation Order)

### W1. Diagnose & Eliminate Warm TTFB Regression (~500 ms → ≤ 280 ms)
- **Problem:** Warm TTFB on `/msp/clients/<id>` measured ~500 ms vs 264 ms baseline, unexplained.
- **Exact Files:**
  - `server/src/app/layout.tsx`
  - `server/src/app/msp/layout.tsx`
  - `server/src/app/msp/clients/[id]/page.tsx`
  - `packages/clients/src/components/clients/ClientDetails.tsx`
  - `packages/clients/src/components/clients/useEntraSyncPermission.ts`
  - `packages/clients/src/components/clients/useHuduClientTab.ts`
  - `packages/clients/src/components/clients/useCredentialsVaultTab.ts`
  - `packages/clients/src/components/clients/useClientEquipmentTab.ts`
  - `packages/clients/src/components/clients/useClientAuditsTab.ts`
- **Concrete Steps:**
  1. **Measure first with `ALGA_SERVER_TIMING=1`:**
     - Add opt-in `ALGA_SERVER_TIMING=1` spans to `server/src/app/layout.tsx` (`generateMetadata`, `getCurrentTenant`, `theme`, `locale`, `featureFlags`, `total-before-render`) and `server/src/app/msp/layout.tsx` (`generateMetadata`, `session`, `principal`, `workspaceNotice`, `onboarding`, `locale`, `selfHostLicensing`, `currency`, `dateFormat`, `dontNotifyDefault`, `whiteLabel`, `total-before-render`) and `server/src/app/msp/clients/[id]/page.tsx` (`generateMetadata`, `product`, `client`, `probes`, `canSubmitServiceRequest`, `total-before-render`).
     - Run 5 warm requests against `/msp/clients/<id>` in prod mode with `ALGA_SERVER_TIMING=1` and record the critical-path breakdown before changing code (specifically check whether `generateMetadata` + `MspLayout` + `ClientPage` serializes or duplicates DB queries, or if `probesPromise` / `preloadLocaleResources` / `onboardingRequest` / `loadDirectoryShell` contention on PgBouncer is dominating TTFB).
  2. **Stream `ClientPage` probes as promises (do not block first byte):**
     - In `server/src/app/msp/clients/[id]/page.tsx`, **only await `productPromise` and `clientPromise`** (needed for `notFound()` and `isAlgaDesk`).
     - Do **not** `await probesPromise` or `await currentUserCanSubmitOnBehalf()` before returning `<ClientDetails />`. Pass `surveySummary`, `initialCanManageEntraSync`, `initialHasInventoryRead`, `initialHasClientAuditsAccess`, `initialHuduContext`, `initialCredentialsTierOk`, and `initialCanSubmitServiceRequest` (or `submitServiceRequestHrefPromise`) as non-blocking promises (same pattern as `initialPulse` / `initialTimeline` / `initialSoftware` and `directoryShell`), each with `.catch(() => undefined)` so unhandled rejections never crash SSR.
     - Update `ClientDetails.tsx` and the 5 probe hooks (`useEntraSyncPermission`, `useHuduClientTab`, `useCredentialsVaultTab`, `useClientEquipmentTab`, `useClientAuditsTab`) to accept `T | PromiseLike<T | undefined> | undefined`, resolving once via `Promise.resolve(initial)` and falling back to the client action only when the resolved value is `undefined`.
  3. **Stream non-first-paint values in `server/src/app/msp/layout.tsx`:**
     - Keep `session`, `principal`, `assertPrincipalRouteOpen`, `locale` (needed for `<html lang>` + SSR strings), and `mspBranding` awaited before first byte.
     - Convert non-first-paint layout values identified as tail contributors in step 1 — starting with `dontNotifyCustomerDefault` (`getDontNotifyCustomerDefaultAction`), `currencyCode` (if not needed before hydration), `dateFormat`, and `onboardingRequest` (if non-admin or when `ALGA_SERVER_TIMING=1` shows it sits on the tail) — to streamed promises consumed in `MspLayoutClient.tsx` / their providers (or keep `currencyCode`/`dateFormat` awaited only if SSR-formatted numbers/dates would flash). Let the `ALGA_SERVER_TIMING=1` trace govern which layout awaits are converted so we do not introduce hydration mismatches.
- **Acceptance Criteria:**
  - `ALGA_SERVER_TIMING=1` logs before/after breakdown recorded in PR/review notes.
  - Warm TTFB on `/msp/clients/<id>` (median of 5 warm requests in prod mode) drops to **≤ 280 ms** (matching or beating the 264 ms baseline, or within ~15 ms with documented breakdown).
  - Zero hydration warnings, zero `notFound()` regressions, and zero client fallback POSTs for any of the streamed probes.

### W2. Eliminate the 5 Residual Shell POSTs (+ `QuickCreateMenu` Permission POST)
- **Codebase Reality Check (from inspecting `HEAD`):**
  - 4 of the 5 named actions are **already seeded** in `server/src/lib/loadDirectoryShell.ts` on `main` and consumed on mount:
    1. `getThemePreferenceAction` → `loadDirectoryShell.ts:84` → `Header.tsx:745` (`ThemeToggle initialPreference`) → `useAppTheme(seed)`
    2. `getTelephonyCallLinkState` → `loadDirectoryShell.ts:82` → `MspLayoutClient.tsx:240` (`MspCallLinkProvider initialState`)
    3. `getUserAvatarUrlAction` → `loadDirectoryShell.ts:78` → `Header.tsx:596` (`useUserAvatar(..., directoryShell?.userAvatar)`)
    4. `getCoManagedPurchaseDiscoveryAction` → `loadDirectoryShell.ts:86` → `SidebarWithFeatureFlags.tsx:197` (`useCoManagedPurchaseNavigation(directoryShell?.coManagedPurchase)`)
  - Enabling `isMspShellSeedRoute(pathname)` in `server/src/app/msp/layout.tsx` (Step 0) activates all 4 seeds on `/msp/clients/[id]`.
  - **5th named action:** `hasSeatTrialRecoveryAction(clientId)` in `server/src/components/co-managed/CoManagedClientIntegration.tsx:41-47` is **not** seeded and fires a client POST on every `/msp/clients/[id]` load whenever `!seatOpen` (even on plain MSP tenants with no trial recovery).
  - **Bonus 6th shell POST discovered on `HEAD`:** `QuickCreateMenu` in `server/src/components/layout/Header.tsx:302-310` fires `resolveCurrentUserGrants(MSP_SUBMIT_PERMISSION_KEYS)` on every mount instead of reading from `directoryShell?.permissions`.
- **Exact Files:**
  - `server/src/lib/loadDirectoryShell.ts`
  - `server/src/components/layout/Header.tsx`
  - `server/src/app/msp/clients/[id]/page.tsx`
  - `packages/clients/src/context/ClientCrossFeatureContext.tsx`
  - `packages/clients/src/components/clients/ClientDetails.tsx`
  - `server/src/components/co-managed/CoManagedClientIntegration.tsx`
  - `packages/ee/src/lib/actions/coManagedSeatTrialRecovery.ts` (CE stub — verify unchanged & inert)
- **Concrete Steps:**
  1. Verify all 4 `loadDirectoryShell.ts` seeds are actually consumed without triggering fallback POSTs on `/msp/clients/<id>` (watch for `useUserAvatar` waiting on `userData` state before calling the hook, or `useAppTheme` firing before `status === 'authenticated'`). Fix any race that still causes a fallback POST.
  2. Add `...MSP_SUBMIT_PERMISSION_KEYS` to `SIDEBAR_PERMISSION_KEYS` in `server/src/lib/loadDirectoryShell.ts:28-31`, and pass `directoryShell?.permissions` into `QuickCreateMenu` in `server/src/components/layout/Header.tsx:297-310` so it reuses the seeded grant promise instead of posting `resolveCurrentUserGrants`.
  3. Seed `hasSeatTrialRecoveryAction(id)` as a non-blocking streamed promise on `server/src/app/msp/clients/[id]/page.tsx`:
     - Only call `hasSeatTrialRecoveryAction(id).catch(() => false)` when `isEnterprise && !isAlgaDesk` (in CE, pass `Promise.resolve(false)` or `undefined` — keeping the EE boundary clean; `packages/clients` only sees a generic optional `initialSeatTrialRecovery?: PromiseLike<boolean> | boolean` prop on `ClientDetails` / `ClientCoManagedIntegrationProps`, with zero `@enterprise` import in `packages/clients`).
     - In `server/src/components/co-managed/CoManagedClientIntegration.tsx:41-47`, when `initialSeatTrialRecovery !== undefined` and `!seatOpen`, resolve the seeded promise instead of posting `hasSeatTrialRecoveryAction(clientId)`. Preserve the fallback POST when rendered outside `/msp/clients/[id]` (e.g., inside a drawer without a seed).
  4. Add/extend unit tests:
     - `server/src/test/unit/loadDirectoryShell.seeds.test.ts` (covers `MSP_SUBMIT_PERMISSION_KEYS` + all 4 shell seeds).
     - Unit test for `ClientCoManagedIntegration` confirming `hasSeatTrialRecoveryAction` is not called when `initialSeatTrialRecovery` is provided, and CE test verifying the stub returns `false`.
- **Acceptance Criteria:**
  - CDP network capture on `/msp/clients/<id>` landing shows **0** client POSTs for `getThemePreferenceAction`, `hasSeatTrialRecoveryAction`, `getTelephonyCallLinkState`, `getUserAvatarUrlAction`, `getCoManagedPurchaseDiscoveryAction`, and `QuickCreateMenu`'s `resolveCurrentUserGrants`.
  - Total landing server-action POSTs drop from **7 → ≤ 2** (ideally 0–1).

### W3. Invalidate Asset Status Cache After Mutations in `AssetStatusesManager.tsx`
- **Problem:** `2a49be7813` added an 8-second in-memory cache (`ASSET_STATUS_CACHE_TTL_MS = 8000`) and `invalidateAssetStatusCache()` in `packages/assets/src/components/shared/useAssetStatusOptions.ts`, but `AssetStatusesManager.tsx` never calls it after mutating statuses, leaving other asset status selects stale for up to 8 seconds after create/update/reorder/archive/restore.
- **Exact Files:**
  - `packages/assets/src/components/settings/AssetStatusesManager.tsx`
  - `packages/assets/src/components/shared/useAssetStatusOptions.ts`
  - `packages/assets/src/components/settings/AssetStatusesManager.test.tsx` (or new unit test next to it)
- **Concrete Steps:**
  1. Import `invalidateAssetStatusCache` from `'../shared/useAssetStatusOptions'` in `packages/assets/src/components/settings/AssetStatusesManager.tsx`.
  2. Call `invalidateAssetStatusCache()` right before `await load()` on every successful mutation path:
     - `save()` after `createAssetStatus` / `updateAssetStatus` succeeds (around line 126)
     - `commitOrder()` after `reorderAssetStatuses` succeeds (around line 151)
     - `confirmArchive()` after `archiveAssetStatus` succeeds (around line 244)
     - `restore()` after `restoreAssetStatus` succeeds (around line 260)
  3. Add unit tests verifying each of the 5 mutation paths (create, update, reorder, archive, restore) calls `invalidateAssetStatusCache()`, and that failed/permission-denied mutations do **not** invalidate unnecessarily (or safely reload).
- **Acceptance Criteria:** All 5 mutations in `AssetStatusesManager.tsx` call `invalidateAssetStatusCache()`; unit tests in `packages/assets` pass.

### W4. Add Contact Dialog: 3 POSTs → 1 POST (`QuickAddTagPicker` `initialTags` + `AsyncClientPicker` `knownClients`)
- **Problem:** Opening "Add contact" from `/msp/clients/<id>` currently fires 3 (or 4 on `main`, with `getContactFormContext`) server-action POSTs:
  1. `getQuickAddContactBootstrap()` (countries + phone types + default country)
  2. `getContactFormContext()` (added on `main` at `QuickAddContact.tsx:150`)
  3. `getAllTags()` triggered by `<QuickAddTagPicker>` / `useTags()`
  4. `searchClientsForPicker({ ids: [client.client_id] })` triggered by `<ClientPicker>` / `<AsyncClientPicker>` hydrating the preselected client name.
- **Exact Files:**
  - `packages/tags/src/components/QuickAddTagPicker.tsx`
  - `packages/clients/src/actions/contactBootstrapActions.ts`
  - `packages/clients/src/components/contacts/QuickAddContact.tsx`
  - `packages/clients/src/components/clients/ClientDetails.tsx`
  - `packages/ui/src/components/ClientPicker.tsx` (already forwards `knownClients` at line 147 — verify no change needed)
  - `packages/ui/src/components/AsyncClientPicker.tsx` (already supports `knownClients` at line 96 — verify selected-id hydration skips `searchClients({ ids })` when `selectedClientId` is in `knownClients`)
- **Concrete Steps:**
  1. **`QuickAddTagPicker` (`packages/tags/src/components/QuickAddTagPicker.tsx`):**
     - Add optional props: `initialTags?: ITag[]` and `skipAutoLoad?: boolean` (needed while a parent's bootstrap request is still in-flight so `QuickAddTagPicker` doesn't race and fire `getAllTags()` on mount).
     - Call `useTags(!skipAutoLoad && initialTags === undefined)` (using the `autoLoad` param added to `TagContext.tsx` in `2a49be7813`).
     - Resolve `existingTags = initialTags ?? (tagContext?.tagsLoaded ? tagContext.tags : localTags)`.
     - Skip the local `getAllTags()` `useEffect` whenever `skipAutoLoad`, `initialTags !== undefined`, or `tagContext?.tagsLoaded` is true.
  2. **Extend `getQuickAddContactBootstrap` (`packages/clients/src/actions/contactBootstrapActions.ts`):**
     - Add `tags: ITag[]` (calling `getAllTags()` inside `guard('tags', ...)` — returning `[]` and marking `'tags'` in `failed` on permission error or throw) and `formContext: ContactFormContext | null` (calling `getContactFormContext()` inside `guard('formContext', ...)`).
     - Keep per-part permission semantics identical by delegating to the existing action functions (no bypassed authz).
  3. **`QuickAddContact` (`packages/clients/src/components/contacts/QuickAddContact.tsx`):**
     - Add optional `knownClients?: readonly PickerClientOption[]` prop and forward it to `<ClientPicker knownClients={knownClients} ... />`.
     - Populate `formContext` and `bootstrapTags` from `getQuickAddContactBootstrap()` (falling back to `getContactFormContext()` only if `failed.has('formContext')`, and letting `QuickAddTagPicker` fall back to `getAllTags()` only if `failed.has('tags')`).
     - Pass `skipAutoLoad={isBootstrapLoading}` and `initialTags={bootstrapTags}` to `<QuickAddTagPicker />`.
  4. **`ClientDetails` (`packages/clients/src/components/clients/ClientDetails.tsx`):**
     - Pass `knownClients={[{ client_id: client.client_id, client_name: client.client_name, client_type: client.client_type, is_inactive: client.is_inactive, logoUrl: client.logoUrl }]}` to `<QuickAddContact />` (memoized with `useMemo` so `AsyncClientPicker` doesn't see a fresh array reference on every render).
  5. **Unit tests:**
     - Test `QuickAddTagPicker` with `initialTags` + `skipAutoLoad` (0 `getAllTags` calls).
     - Extend `packages/clients/src/components/contacts/QuickAddContact.locations.test.tsx` / `clientScope.test.tsx` and add a bootstrap action test verifying Add Contact with `knownClients` triggers only `getQuickAddContactBootstrap` (1 POST) and preserves fallback behavior when a bootstrap part fails.
- **Acceptance Criteria:**
  - Opening "Add contact" from `/msp/clients/<id>` fires **exactly 1** server-action POST (`getQuickAddContactBootstrap`), down from 3–4.
  - Client picker displays the preselected client name immediately without a `searchClientsForPicker` POST; tag suggestions still autocomplete existing contact tags.

### W5. Bundle & Asset Payload Reductions (Ordered Lowest-Risk → Highest-Risk)

#### W5a. Lazy-load `CustodyEventPhotos` in `MspAssetCrossFeatureProvider`
- **Exact Files:**
  - `packages/msp-composition/src/lazy.tsx`
  - `packages/msp-composition/src/assets/MspAssetCrossFeatureProvider.tsx`
- **Concrete Steps:**
  1. Export `LazyCustodyEventPhotos = dynamic(() => import('./assets/CustodyEventPhotos').then((m) => m.CustodyEventPhotos), { ssr: false })` in `packages/msp-composition/src/lazy.tsx`.
  2. Replace static `import { CustodyEventPhotos } from './CustodyEventPhotos'` at `packages/msp-composition/src/assets/MspAssetCrossFeatureProvider.tsx:19` with `LazyCustodyEventPhotos`.
  3. Verify `packages/msp-composition/src/assets/CustodyEventPhotos.test.tsx` and `server/src/test/unit/assets/custodyEventPhotosViewer.test.tsx` continue passing.
- **Acceptance Criteria:** `CustodyEventPhotos` is split out of the `WorkspaceProviders` / MSP shell chunk; custody event photos still render thumbnails and open the document viewer on click.

#### W5b. Eliminate Remaining 7 `import * as` Lucide Imports (~450 KB raw chunk)
- **Exact 7 Files Verified via `rg`:**
  1. `server/src/app/client-portal/request-services/ServiceRequestIcon.tsx` (`import * as LucideIcons from 'lucide-react'`)
  2. `server/src/components/forms/builder/FormBuilder.tsx` (`import * as Icons from 'lucide-react'`)
  3. `server/src/components/forms/builder/FormBuilderTemplateGallery.tsx` (`import * as Icons from 'lucide-react'`)
  4. `packages/tickets/src/components/ticket/TicketExternalLinksSection.tsx` (`import * as LucideIcons from 'lucide-react'`)
  5. `packages/projects/src/components/project-templates/TemplateEditor.tsx` (`import * as LucideIcons from 'lucide-react'`)
  6. `packages/projects/src/components/settings/projects/TenantProjectTaskStatusSettings.tsx` (`import * as LucideIcons from 'lucide-react'`)
  7. `packages/projects/src/components/KanbanBoard.tsx` (`import * as LucideIcons from 'lucide-react'`)
- **Concrete Steps:**
  1. Inspect each of the 7 files to collect the finite icon set used (e.g., status/template/service-catalog icon pickers have a known allowlist of icon names; `TicketExternalLinksSection` has a small set of link-type icons).
  2. Replace each `import * as` with explicit named imports mapped in a `Record<string, LucideIcon>` (with a safe default fallback icon like `HelpCircle` / `Link` / `Folder` for any legacy stored name outside the map). If any form/service-request picker genuinely allows arbitrary Lucide icon names by string, use `lucide-react/dynamic` (`DynamicIcon`) or a lazy-loaded icon map chunk rather than a static namespace import.
  3. Add a lightweight contract test (or ESLint `no-restricted-syntax` rule) banning `import * as ... from 'lucide-react'` across `server/src`, `packages/`, and `ee/server/src`.
- **Acceptance Criteria:** `rg "import \* as .*lucide-react" server/ packages/ ee/` returns zero matches; no ~450 KB full-Lucide chunk appears in `page_client-reference-manifest.js` for `/msp/clients/[id]` or `/msp/tickets/[id]`; icon rendering verified on touched screens.

#### W5c. Remove `@js-temporal/polyfill` from Client Root Bundle (~39 KB gz / 153 KB raw)
- **Root Causes Verified in Code & Prod Manifest (`b8ed3ec9` chunk):**
  1. `packages/types/src/lib/temporal.ts` has `import { Temporal } from '@js-temporal/polyfill'` solely for `isTemporalDate(value)` (0 callers repo-wide), and `packages/types/src/index.ts:23` does `export * from './lib/temporal'` — pulling `@js-temporal/polyfill` into every client page!
  2. `packages/validation/src/lib/utils.ts:8,104` has `import { Temporal } from '@js-temporal/polyfill'` solely for `plainDateSchema = z.instanceof(Temporal.PlainDate)` (re-exported by `packages/validation/src/index.ts:24`, imported by `ClientDetails.tsx`), which has only 2 server/scheduling schema callers (`server/src/lib/schemas/timeSheet.schemas.ts` and `packages/scheduling/src/schemas/timeSheet.schemas.ts`).
  3. `packages/core/src/lib/validation.ts:44` also defines `plainDateSchema = z.instanceof(Temporal.PlainDate)` — verify it is never imported by any `'use client'` module.
- **Concrete Steps:**
  1. In `packages/types/src/lib/temporal.ts`: change to `import type { Temporal } from '@js-temporal/polyfill';` and implement `isTemporalDate` without a runtime import (duck-type: `typeof value === 'object' && value !== null && (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === 'Temporal.PlainDate'`).
  2. In `packages/validation/src/lib/utils.ts` (and `packages/validation/src/index.ts` / `packages/validation/src/lib/schemas/index.ts`): remove the value import of `Temporal` from `utils.ts`; either move `plainDateSchema` to a dedicated subpath `@alga-psa/validation/temporal` (updating the 2 `timeSheet.schemas.ts` callers) or implement `plainDateSchema` via `z.custom<Temporal.PlainDate>(isTemporalDate, 'Expected Temporal.PlainDate')` (zero runtime `@js-temporal/polyfill` import, identical validation behavior).
  3. Rebuild `packages/types`, `packages/validation`, and `server` prod bundle; inspect `/msp/clients/[id]/page_client-reference-manifest.js` to confirm **no** initial chunk on `/msp/clients/[id]` contains `Temporal.PlainDate` / `@js-temporal/polyfill`. (If any other client file still pulls it in — e.g., `packages/tickets/src/lib/ticketFilterPredicates.ts` or `packages/billing/src/components/...` — trace via manifest and ensure those remain route/lazy-split, not in the root/client-detail initial chunk.)
- **Acceptance Criteria:** Zero `@js-temporal/polyfill` code in `/msp/clients/[id]` initial JS chunks (~39 KB gz saved); `packages/types`, `packages/validation`, and `timeSheet.schemas` unit tests pass.

#### W5d. Lazy-load PostHog (and Its Bundled Sentry Error-Tracking Code, ~54 KB gz / 163 KB raw)
- **Codebase Reality Check:** `@sentry/*` is **not** installed in `server/package.json` (only in `ee/mobile`). The ~54 KB gz (`163 KB` raw chunk `6a1f7758` in the prod manifest) is `posthog-js` (which includes PostHog's built-in Sentry integration/error-tracking modules), statically imported in the root layout via `server/src/components/providers/PostHogProvider.tsx` (`import posthog from 'posthog-js'` + `posthog-js/react`) and consumed via `usePostHog()` in:
  - `packages/ui/src/components/analytics/PostHogUserIdentifier.tsx`
  - `packages/ui/src/hooks/useFeatureFlag.tsx`
  - `packages/analytics/src/client.ts`
  - `packages/onboarding/src/hooks/useOnboardingProgress.tsx`, `DashboardOnboardingSection.tsx`, `DashboardOnboardingSectionPreference.tsx`
  - `packages/auth/src/components/SignOutDialog.tsx`, `RegisterForm.tsx`
- **Concrete Steps:**
  1. Add a lightweight, dependency-free `PostHogClientContext` + `usePostHogClient()` hook in `packages/ui` (returning `null` until PostHog finishes dynamic loading — note that `useFeatureFlag` and `PostHogUserIdentifier` already handle a `null` client gracefully and serve server-bootstrapped flags from `FeatureFlagBootstrapProvider` on first paint).
  2. Update `server/src/components/providers/PostHogProvider.tsx`:
     - Remove static `import posthog from 'posthog-js'` and `import { PostHogProvider as PHProvider } from 'posthog-js/react'`.
     - After hydration (inside `useEffect`, scheduled via `requestIdleCallback` with a `setTimeout(..., 1500)` fallback, and skipping `ANALYTICS_FREE_PATH` and when `!isPostHogEnabled()`), dynamically `const { default: posthog } = await import('posthog-js')`, call `posthog.init(...)` with the exact existing config/bootstrap flags, and publish the initialized client into `PostHogClientContext` (and `analytics` adapter in `packages/analytics/src/client.ts`, queuing early `.capture()` calls until loaded).
  3. Migrate the 8 client consumers above from `import { usePostHog } from 'posthog-js/react'` to `usePostHogClient()` (keeping `useCapability` completely decoupled as already asserted by `useCapability.test.tsx`).
  4. Verify `packages/ui/src/hooks/useFeatureFlag.test.tsx`, `useCapability.test.tsx`, `packages/projects/src/components/projectDetailTimelineBootstrap.render.test.tsx`, and `server/src/test/unit/components/EmailProviderConfiguration.test.tsx` still pass.
- **Acceptance Criteria:**
  - `posthog-js` chunk (~54 KB gz / 163 KB raw) is no longer in the initial blocking `<script>` set of `server/src/app/layout.tsx` or `/msp/clients/[id]`; it loads asynchronously after idle only when `isPostHogEnabled()` is true and not on `/quote/*`.
  - Server-bootstrapped feature flags render on first paint with zero flicker; `$pageview` and user identification still fire once PostHog loads.

#### W5e. Track Down & Split the ~418 KB Workflow Editor / Provider Chunk
- **Exact Investigation & Remediation Steps:**
  1. After Step 0 + W5a–W5d, run a prod build and inspect `/msp/clients/[id]/page_client-reference-manifest.js` (listing all initial JS chunks sorted by size + matching module owners).
  2. Identify whichever chunk (~400+ KB raw) still loads on `/msp/clients/[id]` landing:
     - Check `ee/server/src/user-activities/workflowTasks.client.tsx` (confirm `next/dynamic` of `TaskForm` does not statically pull `@rjsf` / `ajv` / `@alga-psa/workflows/components` barrel or `workflow-designer` into `WorkspaceProviders`).
     - Check `server/src/components/layout/MspLayoutClient.tsx` and `DefaultLayout.tsx` (in the pre-`2a49be7813` manifest, `app/msp/layout-*.js` and `73403` / `71896` referenced `WorkflowTaskForm`, `rjsf`, `workflow`, and `big-calendar`). Ensure `MspActivityCrossFeatureProvider.tsx`, `MspSchedulingCrossFeatureProvider.tsx`, `MspDocumentsCrossFeatureProvider.tsx`, `RightSidebar.tsx`, and `QuickAskOverlay.tsx` do not statically import any workflow designer, `reactflow`, `@rjsf`, or rich-text editor code.
     - Check if any `next/link` prefetch on `/msp/workflow-editor` (in `Sidebar.tsx`) is triggering a background prefetch of the workflow editor chunk on landing — verify `prefetch={false}` on sidebar nav links if prefetching is what appeared in CDP network logs.
  3. Split any remaining static heavy import behind `next/dynamic({ ssr: false })` or route-level isolation.
- **Acceptance Criteria:** No workflow-editor, `reactflow`, or `@rjsf` chunk appears in `/msp/clients/[id]` initial landing script requests; `/msp/workflow-editor` and workflow task inbox forms continue working end-to-end.

#### W5f. Drop `@radix-ui/themes/styles.css` (82 KB gz CSS)
- **Codebase Reality Check:** Only **49** non-test source files in the entire repository import from `@radix-ui/themes`, using just 7 primitives:
  - `Theme` (2 files): `server/src/components/providers/ThemeBridge.tsx`, `packages/ui/src/components/Drawer.tsx`
  - `Button` (1 file): `packages/clients/src/components/clients/ServiceCatalog.tsx`
  - `Text`, `Heading`, `Flex`, `Box`, `Card` (46 files across `packages/billing`, `packages/clients`, `packages/assets`, `packages/scheduling`, `packages/documents`, `packages/auth`, `packages/client-portal`, `server/src/components/settings`)
- **Concrete Steps:**
  1. Replace the 1 `Button` import in `packages/clients/src/components/clients/ServiceCatalog.tsx` with `@alga-psa/ui/components/Button`.
  2. Replace `Card`, `Box`, `Flex`, `Text`, `Heading` across the 46 files with `@alga-psa/ui/components/Card` and semantic HTML (`<div>`, `<span>`, `<p>`, `<h2>`/`<h3>`) + Tailwind utility classes (`flex`, `items-center`, `gap-*`, `text-sm`, `font-semibold`, semantic `text-[rgb(var(--color-text-*))]` tokens — no raw hardcoded grays that break dark mode).
  3. Remove `<Theme>` from `server/src/components/providers/ThemeBridge.tsx` and `packages/ui/src/components/Drawer.tsx`:
     - In `ThemeBridge.tsx`, preserve `MantineProvider` and the pre-mount `visibility: hidden` wrapper (`<div style={!mounted && !showBeforeMount ? { visibility: 'hidden' } : undefined}>{children}</div>`) so dark-mode flash behavior is unchanged.
     - In `Drawer.tsx`, remove the redundant `<Theme>` wrapper around drawer portal content (verify dark mode inside drawers still inherits from `document.documentElement` class/data-theme).
  4. Remove `import '@radix-ui/themes/styles.css';` from `server/src/app/layout.tsx:40`, remove the `.radix-themes` override block from `server/src/app/font-overrides.css`, remove `@radix-ui/themes` from `server/package.json` (and any package.json referencing it), and remove obsolete `vi.mock('@radix-ui/themes', ...)` stubs from unit tests.
  5. **Visual smoke check (light + dark mode):** Clients full view, Client Billing / Contracts / Quotes tabs, Contacts edit/view, Assets details/form, Scheduling details, Settings → Users/Roles/Policies, and Client Portal settings.
- **Acceptance Criteria:**
  - `rg "@radix-ui/themes" server/ packages/ ee/` returns zero matches in source and config.
  - CSS transfer size on `/msp/clients/<id>` drops by **~80+ KB gz**.
  - Light and dark mode render cleanly across all touched modules (including drawers) with no broken typography or card borders.

### W6. Ops / Environment: Configure `HOCUSPOCUS_JWT_SECRET` on `qa1` (and Check Compose Parity)
- **Root Cause Verified:** `server/src/lib/hocuspocusJwt.ts:13` and `hocuspocus/hocuspocusJwtSecret.js:13` throw `Error('HOCUSPOCUS_JWT_SECRET is required in production')` when `NODE_ENV=production` and `HOCUSPOCUS_JWT_SECRET` is unset. `server/src/app/api/notifications/live-token/route.ts:31` catches this and returns HTTP `503` on every page; `/api/tickets/[id]/live-token` / ticket page returns `500`. Neither `docker-compose.yaml` nor `docker-compose.base.yaml` currently forwards `HOCUSPOCUS_JWT_SECRET` to `server` and `hocuspocus`.
- **Concrete Steps:**
  1. **Ops on `qa1`:** Set the same `HOCUSPOCUS_JWT_SECRET` value on both `server` and `hocuspocus` containers on `qa1` (e.g., via `qa1`'s workspace/stack env file or secrets mount) and restart `server` + `hocuspocus`.
  2. **Optional compose hygiene (only if safe for local/Seattle dev stacks):** Check if `/etc/alga-workspace/compose.workspace.yaml` or `docker-compose.base.yaml` should pass `HOCUSPOCUS_JWT_SECRET: ${HOCUSPOCUS_JWT_SECRET:-}` (without embedding a hardcoded production secret in compose — never weaken the production guard in `hocuspocusJwt.ts`!).
  3. **Verify:** On `qa1`, load `/msp/clients/<id>` and confirm `GET /api/notifications/live-token` returns HTTP `200` (not `503`), and open a ticket detail page (`/msp/tickets/<id>`) confirming HTTP `200` (not `500`) and live-token issuance succeeds.
- **Acceptance Criteria:** Zero `503` from `/api/notifications/live-token` on `/msp/clients/<id>` and HTTP `200` on `/msp/tickets/<id>` on `qa1`.

---

## Out of Scope (Deliberately Not Doing in This Card)

- **Re-architecting other MSP detail pages** (Tickets, Projects, Assets, Opportunities, Contacts full view) beyond shared shell/layout/bundle wins that benefit them automatically.
- **Removing `@mantine/core/styles.css` or replacing BlockNote/ProseMirror** — BlockNote depends on Mantine; those are already lazy-loaded off `/msp/clients/[id]` landing.
- **Replacing `@js-temporal/polyfill` in server-side billing/scheduling/jobs code** — only removing it from the client initial bundle is in scope.
- **Building a new cross-request server cache or Redis cache layer** for shell seeds or client probes (all streaming/seeding stays per-request and respects existing auth/tenant/permission boundaries).
- **Changing default permission rules, capability admission logic, or CE/EE licensing behavior** — every optimization preserves identical authz and edition gating.
- **Weakening `HOCUSPOCUS_JWT_SECRET` production enforcement** in `server/src/lib/hocuspocusJwt.ts` or `hocuspocus/hocuspocusJwtSecret.js` — fix the env configuration, never bypass the prod check.
- **Restoring `qa@emeraldcity.oz`'s original password hash** unless explicitly requested during QA teardown (note the hash is preserved in the earlier session scratchpad `qa_old_hash.txt` for `user_id 980aa97f-d375-4ba3-9979-a73ecae185ca`).

---

## Key Risks & Mitigations

1. **Merge/Reconcile Drift Between `origin/env/env-qilyael62u` (`33ce4fc808`) and `origin/main` (`34f2dd8f6c`) [HIGH]:**
   - 66 files changed on both branches (notably `loadDirectoryShell.ts`, `msp/layout.tsx`, `layout.tsx`, `ClientDetails.tsx`, `QuickAddContact.tsx`, `useAppTheme.tsx`, and 36 locale JSON files).
   - *Mitigation:* Follow the explicit per-file conflict rules in Step 0; run `git diff main...HEAD` review on those 7 core files plus full `tsc --noEmit` and unit suites before proceeding to Phase 2.
2. **Visual Regressions from Removing `@radix-ui/themes/styles.css` (W5f) [MEDIUM–HIGH]:**
   - Radix Themes CSS sets subtle defaults (spacing, font scaling, card padding, portal dark-mode inheritance) across 49 files, especially in Billing (14+ files), Scheduling, Assets, and Drawers.
   - *Mitigation:* Land W5f as its own isolated commit(s) at the end of W5 so it can be reverted independently if needed; verify every touched surface in both light and dark mode (especially drawers after removing `<Theme>` from `Drawer.tsx`).
3. **Streaming Layout/Page Values Causing Hydration Mismatches or Unhandled Rejections (W1) [MEDIUM]:**
   - Unawaited promises passed from Server Components to Client Components must always attach `.catch(...)` so rejected promises don't crash the RSC stream, and values rendered into initial HTML (like `locale`, `theme`, `client_name`) must stay awaited.
   - *Mitigation:* Drive W1 strictly from `ALGA_SERVER_TIMING=1` measurements; stream only non-blocking probes and deferred shell values; check browser console for zero React hydration warnings.
4. **PostHog Lazy-Loading Breaking Feature Flags or Early Analytics Events (W5d) [MEDIUM]:**
   - Components calling `useFeatureFlag` or `analytics.capture` during mount could misread flags if they don't fall back to `FeatureFlagBootstrapProvider`.
   - *Mitigation:* Keep `FeatureFlagBootstrapProvider` synchronous in `PostHogProvider.tsx` (zero change to server-bootstrapped flags), queue early `analytics.capture()` calls until dynamic `import('posthog-js')` resolves, and preserve the `ANALYTICS_FREE_PATH` (`/quote/*`) exclusion.
5. **CE Build Breakage on EE-Only Seams (V4, W2, W5e) [MEDIUM]:**
   - Touching `hasSeatTrialRecoveryAction`, `workflowTasks.client.tsx`, and `MspActivityCrossFeatureProvider` sits directly on the CE/EE boundary (`@enterprise/*`, `@alga-psa/workflows/*`).
   - *Mitigation:* Keep all EE imports behind `@enterprise/*` or `server/src` / `ee/` (never inside `packages/clients` or `packages/msp-composition`), add CE stub unit tests, and run `EDITION=community npm run build:ce` (or CI CE check) before handoff.
6. **Stale Dev/Prod Build Confusion During Measurement [LOW–MEDIUM]:**
   - Uncommitted edits leave Seattle prod mode serving the previous bundle (`stale: true`).
   - *Mitigation:* Always run `~/.local/bin/alga-workspace-source server-rebuild --dirty --wait` (and verify `stale: false`) before every CDP / `ALGA_SERVER_TIMING=1` / visual measurement.

---

## Final Verification & Measurement Gates

Before completing Draft Implementation, record a before/after summary table on `/msp/clients/<id>` (prod mode, `stale: false`):
- **Network / POSTs:** Landing POST count (target: ≤ 2, 0 for the 5 residual shell actions), Add Contact POST count (target: 1), Billing focus POST count (confirm no regression from 2–5).
- **Latency:** Warm TTFB median of 5 loads with `ALGA_SERVER_TIMING=1` breakdown (target: ≤ 280 ms).
- **Payloads:** Total JS transfer (target: drop by ≥ 500 KB raw / ~100+ KB gz from W5a–W5e), total CSS transfer (target: drop by ~82 KB gz from W5f), fonts (confirm ≤ 384 KB, no `Inter-VariableFont_opsz,wght.ttf`).
- **Automated Checks:**
  - `npx tsc --noEmit` across touched packages and `server`.
  - Targeted Vitest suites: `packages/user-activities`, `packages/msp-composition`, `packages/assets`, `packages/clients`, `packages/tags`, `packages/ui`, and `server` unit tests covering `loadDirectoryShell`, `custodyEventPhotosViewer`, and CE stubs.
  - CE build check (`EDITION=community`) confirms no `ee/` leakage.
