# Implementation Plan: Open Exact QuickBooks or Xero Exceptions Behind the Count and Explain Each One

- **Card:** `1d57c657-d470-444e-ac9c-676e3ac74153`
- **PSA Ticket:** `alga-2027-0003997`
- **Coordinated Task Lifecycle Work:** `e335db28` / `ead48d2f` (`alga-2027-0003990`, `9cdf9845` / `alga-2026-0003779`)
- **Base Commit:** `e193c30e00`
- **Status:** Design Session deliverable (plan only — no implementation code in this commit)

---

## 1. Problem & Current-State Diagnosis

When an operator exports an invoice successfully and a sync cycle observes unmapped incoming payments (for example, four QuickBooks payments referencing four different unmapped invoices), the product currently breaks trust at four places:

1. **Count and notification route to generic User Activities:**
   - `packages/billing/src/components/accounting/QboSyncHealthPanel.tsx` (`line 134`) sets `href: '/msp/user-activities'` for the `Open exceptions` tile.
   - `packages/billing/src/services/accountingSync/syncNotificationService.ts` (`line 95`) sets `link: '/msp/user-activities'` in `notifyNewExceptions`.
   - Landing on `/msp/user-activities` applies the operator's saved filters (`activitiesTableFilters`), saved default view (`activitiesAppliedListView` / `defaultViewId`), and saved view mode (`cards` vs `table`), so unrelated filters (e.g., `Tickets`, specific clients, closed items, date ranges, search text) can hide the exception tasks completely or mix them with non-accounting items.
2. **Count, notifications, and list do not share one scope or permission rule:**
   - `WorkflowTaskSyncExceptionService.countOpen(targetRealm)` (`packages/billing/src/services/accountingSync/syncExceptionService.ts:202-221`) filters only by `system_task_definition_task_type IN (...)`, `status IN OPEN_EXCEPTION_STATUSES`, and `context_data->>'realm' = targetRealm`.
   - It does **not** filter by `adapter_type` (provider), does **not** filter `is_hidden`, and does **not** apply `applyWorkflowTaskAccess` (`shared/workflow/persistence/workflowTaskAccess.ts`).
   - Meanwhile, `getAccountingSyncHealth` (`packages/billing/src/actions/accountingSyncActions.ts:536-626`) gates on `accounting_integrations:catalog_read`, so a `catalog_read` user who is **not** in the MSP Admin role sees `openExceptions: 4` on the health card while User Activities shows `0` tasks.
   - Conversely, `WorkflowTaskSyncExceptionService.openTaskQuery` (`syncExceptionService.ts:79-87`) deduplicates only by `(task_type, dedupe_key)` (`entityType:entityId`) without `adapter_type` or `realm`, risking cross-organization / cross-provider collisions when two companies share an external ID (e.g. sandbox ID `"1"`).
   - `DefaultSyncNotificationService` (`syncNotificationService.ts:24-36`) queries `LOWER(roles.role_name) = 'admin'` without `roles.msp = true`, and hardcodes `"QuickBooks"` in `notifyConnectionExpired`, `notifyTokenExpiring`, and `notifyNewExceptions` — even for Xero connections.
3. **Exception messages omit required operational context and mix provider IDs with invoice numbers:**
   - `paymentApplier.ts` (`lines 562-574`) stores only `{ external_payment_id, reference, unmapped_external_invoice_ids, total_amount, realm }`. It omits `adapter_type`, direction, currency, transaction/occurrence time, client name/ID when known, provider invoice numbers vs provider IDs, impact, and next step.
   - `server/migrations/20260611100200_create_accounting_sync_task_definitions.cjs` defines `accounting-sync-exception-form` with only `message` (`AlertWidget`), `details` (a textarea fed by `JSON.stringify(input.context, null, 2)` in `syncExceptionService.ts:103`), and a generic `settingsLink`.
   - Several appliers hardcode `"QuickBooks"` (`customerApplier.ts:39`, `creditApplicationApplier.ts:174-278`) and `integrations.json` (`line 3013`) hardcodes `"Xero"` in `outstandingItemsReconnect`.
   - `packages/core/src/lib/i18n/config.ts` (`line 279`) does not include `msp/integrations` on `/msp/user-activities`, and `DefaultSyncNotificationService` emits English-only strings through `system-announcement`.
4. **Task lifecycle actions in User Activities drawer are incomplete:**
   - `ActivityDetailViewerDrawer.tsx` (`lines 479-538`) renders `TaskForm` for `WORKFLOW_TASK` items without Claim / Unclaim controls, claimant/status display, or Dismiss action, and `ActivityActionMenu.tsx` (`line 145`) routes `edit` to `/msp/workflow/tasks/${activity.id}`, which has no page route under `server/src/app/msp/`.

---

## 2. Shared Query & Scope Contract (Count = Notification = List)

Create a single shared contract module in `shared/workflow/persistence/accountingExceptionScope.ts` (exported from `shared/workflow/persistence/index.ts`) so `WorkflowTaskSyncExceptionService`, `getAccountingSyncHealth`, `ee/server/src/user-activities/workflowTasks.server.ts`, and User Activities URL helpers evaluate the **exact same predicate**.

### 2.1 Canonical Constants & Scope Shape

```ts
export const ACCOUNTING_EXCEPTION_TASK_TYPES = [
  'accounting_sync_drift',
  'accounting_sync_unmapped_payment',
  'accounting_sync_export_error',
  'accounting_sync_customer_unlinked',
  'accounting_connection_expired',
] as const;

export const OPEN_EXCEPTION_STATUSES = [
  ...OPEN_STATUSES, // ['pending', 'claimed']
  'in_progress',    // legacy rows if present
] as const;

export interface AccountingExceptionScopeFilter {
  adapterType?: 'quickbooks_online' | 'xero';
  targetRealm?: string;
  /** Xero connection id + uniquely owned xeroTenantId aliases for historical rows. */
  realmAliases?: string[];
  /** Realms/connections known to belong to `adapterType`, used only when legacy rows lack context_data.adapter_type. */
  providerOwnedRealms?: string[];
  /** When true (default for Open exceptions), constrain to OPEN_EXCEPTION_STATUSES and non-hidden rows. */
  openOnly?: boolean;
}
```

### 2.2 Single SQL Predicate (`applyAccountingExceptionScope`)

Both `WorkflowTaskSyncExceptionService.countOpen` and `fetchWorkflowTaskActivities` (when the accounting-exception scope is active) call `applyAccountingExceptionScope(query, scope, subject)`:

1. **Task definition & types:**
   - `wt.task_definition_type = 'system'`
   - `wt.system_task_definition_task_type IN ACCOUNTING_EXCEPTION_TASK_TYPES`
2. **Open states & visibility (when `openOnly !== false`):**
   - `wt.status IN ('pending', 'claimed', 'in_progress')` (excludes `completed`, `cancelled`, `canceled`, `expired`)
   - `(wt.is_hidden = false OR wt.is_hidden IS NULL)`
3. **Provider (`adapter_type`) & Organization (`realm`):**
   - Target realms = `uniqueNonEmpty([targetRealm, ...(realmAliases ?? [])])`.
   - `wt.context_data->>'realm' IN (targetRealms)` (when `targetRealm` is supplied).
   - Provider match when `adapterType` is supplied:
     - `wt.context_data->>'adapter_type' = adapterType`, OR
     - legacy rows where `wt.context_data->>'adapter_type' IS NULL` AND (`providerOwnedRealms` is empty? never assume — match only when `wt.context_data->>'realm'` is in `providerOwnedRealms` or equals `targetRealm` resolved for that `adapterType`).
     - Note: Every new/updated exception written by `WorkflowTaskSyncExceptionService` will stamp `adapter_type` in `context_data`, eliminating ambiguity going forward.
4. **Permissions (`WorkflowTaskSubject`):**
   - Both `countOpen` and `fetchWorkflowTaskActivities` call `applyWorkflowTaskAccess(query, subject)` from `shared/workflow/persistence/workflowTaskAccess.ts`:
     - Caller must be `internal` (or `service` principal using its own key); client portal users get 0.
     - Assigned tasks (`assigned_users` or `assigned_roles` non-empty) are visible/counted only if `subject.userId` is in `assigned_users` OR `subject.roleIds` intersects `assigned_roles` (with principal intersection when acting-as).
     - Unassigned tasks are visible/counted while `pending`, otherwise only to `claimed_by` or `completed_by`.
   - In `getAccountingSyncHealth` (`packages/billing/src/actions/accountingSyncActions.ts`):
     - Keep `checkCatalogReadAccess(user)` as the outer gate for the health panel.
     - Resolve `subject = await resolveWorkflowTaskSubject(knex, tenant, user)` and pass `{ adapterType, targetRealm: realm, realmAliases, subject }` to `WorkflowTaskSyncExceptionService(knex, tenant).countOpen(...)`.
     - Result: an operator with `catalog_read` + MSP Admin role sees `4` and opens `4`; a restricted user with `catalog_read` only (no Admin role and not assigned to any exception task) sees `0` and opens `0`; a restricted user assigned/claimed on 1 specific task in Org A sees `1` in Org A and `0` in Org B, matching User Activities identically.
   - Keep `countOpen(targetRealm)` signature backwards-compatible for existing tests by accepting either `string | AccountingExceptionQueryOptions` (where omitting `subject` preserves internal/system-level counts for non-user test callers, while user-facing actions always pass `subject`).

---

## 3. User Activities Deep-Link & Filter Bypass (With Ownership Sync)

### 3.1 Canonical Deep-Link URL Builder

Add a pure URL helper (e.g. `buildAccountingExceptionsUrl` in `@alga-psa/user-activities/lib/activityBoardLink`, plus a thin constant/path builder usable from `packages/billing` without circular deps — e.g. in `shared/workflow/persistence/accountingExceptionScope.ts` or `@alga-psa/types`):

```text
/msp/user-activities?scope=accounting-exceptions&provider=<quickbooks_online|xero>&realm=<targetRealm>
```

Wire **both** entry points to this exact builder:
1. `QboSyncHealthPanel.tsx`: `Open exceptions` tile uses `buildAccountingExceptionsUrl({ adapterType, targetRealm: defaultRealm })` when `defaultRealm` is present.
2. `DefaultSyncNotificationService.notifyNewExceptions`: stores `link = buildAccountingExceptionsUrl({ adapterType, targetRealm: realm })` on every `internal_notifications` row.
   - Bell arrival toast (`NotificationBell.tsx:79`), dropdown click (`NotificationDropdown.tsx:96-98`), and notification detail drawer (`NotificationDetailView.tsx:199`) all navigate to `notification.link`.

### 3.2 Bypassing Unrelated Saved Filters & Saved Views

In `packages/types/src/interfaces/activity.interfaces.ts`:
- Extend `ActivityFilters` with optional:
  - `taskScope?: 'accounting_exceptions'`
  - `accountingProvider?: 'quickbooks_online' | 'xero'`
  - `accountingRealm?: string`

In `packages/user-activities/src/lib/activityFilterValues.ts`:
- Recognize URL params `scope`, `provider`, `realm` via `ACCOUNTING_EXCEPTION_LINK_PARAMS` (kept out of `ACTIVITY_LIST_PARAMS` saved-view serialization, or handled as a dedicated visit-scoped override so saved views in `list_views` are never mutated).
- Export `parseAccountingExceptionAddress(searchParams: URLSearchParams): { provider: 'quickbooks_online' | 'xero'; realm: string } | null` validating `scope === 'accounting-exceptions'`, `provider in ['quickbooks_online', 'xero']`, and non-empty `realm`.

In `packages/user-activities/src/hooks/useActivityListViews.ts` and `useActivityFilterState.ts`:
- When `parseAccountingExceptionAddress(address)` returns a target:
  - Set `skipsStartView = true` so `defaultViewId` and `remembered` saved views are **never** auto-applied.
  - Initialize an **ephemeral override** (`initialOverride` in `useActivityFilterState` / `base.setOverrideFilters`) with **only**:
    ```ts
    {
      types: [ActivityType.WORKFLOW_TASK],
      isClosed: false,
      taskScope: 'accounting_exceptions',
      accountingProvider: target.provider,
      accountingRealm: target.realm,
    }
    ```
  - This bypasses **all** unrelated saved filters (`clientIds`, `priorityIds`, `ticketBoardIds`, `ticketStatusIds`, `ticketTagIds`, `projectIds`, `phaseIds`, `projectTaskTagIds`, `dueDateStart/End`, `createdAtStart/End`, `isClosed: true`, `search`, `opportunityScope`, etc.) **for this visit only** without calling `setSavedFilters` or touching `activitiesAppliedListView`.
  - In `UserActivitiesDashboard.tsx`:
    - Force `effectiveViewMode` to `'table'` ephemerally (same pattern as `focusActivityKey` — never writes `activitiesDashboardViewMode`).
    - When the user clicks `Clear accounting exception filter` (or switches views/clears the scope), remove `scope`/`provider`/`realm` from the URL via `router.replace` and `clearOverride()`, restoring their saved filters and saved view intact.
  - In `ActivitiesDataTableSection.tsx`:
    - When `filters.taskScope === 'accounting_exceptions'`, force `ephemeralListViewMode = 'flat'` (or allow table render directly with status, client, created time, assignee/claimant, and actions) and render a scoped header/alert banner:
      - Shows provider label (`QuickBooks` or `Xero`), organization display name / realm (fetched via a small EE-gated label lookup or passed/resolved safely), and a `Show all activities` button (`clearOverride` + strip URL params).
      - Crucially: `useActivitiesCache.ts` (`lines 65-78`) keys cache entries on `generateCacheKey(filters, ...)` — update `generateCacheKey` to serialize `taskScope`, `accountingProvider`, and `accountingRealm` cleanly, and clear/skip stale cache after mutations.

### 3.3 Keeping Claim, Ownership & Resolution Synced with User Activities

1. **Expose ownership & exception metadata on `WorkflowTaskActivity`:**
   - In `packages/types/src/interfaces/activity.interfaces.ts`: add `claimedBy?: string`, `claimedAt?: ISO8601String`, `systemTaskType?: string` to `WorkflowTaskActivity`, and populate them in `workflowTaskToActivity` (`packages/types/src/interfaces/activity.interfaces.ts:426-450`).
   - In `packages/user-activities/src/actions/activityAggregationActions.ts`: include `claimedBy` in `withAssigneeNames` lookup (or populate `claimedByName`) and map `clientName` / `clientId` when `task.context_data?.alga_client_id` / `client_name` is present so the User Activities table's `Client` and `Assignee` columns display known clients and claimants without raw UUIDs.
2. **Claim / Unclaim / Dismiss / Complete directly in `ActivityDetailViewerDrawer`:**
   - Currently `ActivityDetailViewerDrawer.tsx` (`lines 479-538`) only mounts `TaskForm`. Extend the `@alga-psa/user-activities/client/workflow-tasks` seam (`ee/server/src/user-activities/workflowTasks.client.tsx` + `ActivityCrossFeatureContext.tsx`) to expose `claimTask`, `unclaimTask`, and `getTaskDetails` / `dismissTask` cleanly in EE (remaining `undefined` / inert in CE).
   - Inside `ActivityDetailViewerDrawer.tsx` for `ActivityType.WORKFLOW_TASK`:
     - Show task status badge (`pending` / `claimed` / `completed` / `cancelled`), claimed-by user name, assigned role/users, and created/last-seen timestamps.
     - Render **Claim task** (when `status === 'pending'`) and **Unclaim task** (when `status === 'claimed'` and `claimedBy === currentUser.user_id`), plus **Dismiss** (when open).
     - On Claim, Unclaim, Complete, or Dismiss: call `invalidateCache(ActivityType.WORKFLOW_TASK)`, `notifyInvalidated()`, refresh drawer details (on claim/unclaim) or close & refresh (on complete/dismiss), AND dispatch `window.dispatchEvent(new CustomEvent('accounting-exceptions-changed'))` so any mounted `QboSyncHealthPanel` immediately refreshes `openExceptions`.
   - Fix `ActivityActionMenu.tsx` (`line 145`): since `/msp/workflow/tasks/[id]` has no route, remove the broken `edit` -> `/msp/workflow/tasks/${activity.id}` entry (or only emit `'edit'` in `generateWorkflowTaskActions` when a valid page exists) so `View details` opens the drawer cleanly.
3. **Database-level sync guarantees:**
   - Claiming sets `status = 'claimed'`, `claimed_by = userId`, `claimed_at = now` while leaving `assigned_roles` intact (`[mspAdminRole]`). Because `'claimed'` is in `OPEN_EXCEPTION_STATUSES`, `countOpen` keeps counting the task (`4` stays `4`) and the User Activities list keeps showing it with updated claimant ownership.
   - Completing (`submitTaskFormForApi`), dismissing (`dismissTask`), or cancelling (`cancelWorkflowTask` / `updateActivityStatus`) sets `status = 'completed' | 'cancelled'`, removing it from `OPEN_EXCEPTION_STATUSES` in both `countOpen` and User Activities (`4 -> 3`).
   - Reassigning (`reassignWorkflowTask` -> `assigned_users = [newAssigneeId]`) immediately makes the task visible/counted for `newAssigneeId` via `applyWorkflowTaskAccess` in both `countOpen` and User Activities.

---

## 4. Required Message Fields, Provider Labels & Translations

### 4.1 Structured Exception Context Contract

Standardize `SyncExceptionInput.context` (`packages/billing/src/services/accountingSync/syncExceptions.types.ts`) across all five accounting exception types so every task carries both machine-readable fields and display-safe references (without dumping raw JSON into `details`):

| Field | Purpose & Source |
| --- | --- |
| `adapter_type` | `'quickbooks_online' \| 'xero'` (always required) |
| `provider_label` | `'QuickBooks'` or `'Xero'` (server fallback; UI localizes via `adapter_type`) |
| `realm` | Connection/company key (`targetRealm`) |
| `organisation_name` | Human-readable company/org name when available (`xeroConnections[realm].tenantName`, or QBO `CompanyInfo.CompanyName` cached in connection metadata when available; fallback to `realm`) |
| `direction` | `'inbound' \| 'outbound'` (`inbound` for polled payments/drift/voids/customers; `outbound` for exports/pushes/credit applications) |
| `occurred_at` | ISO 8601 timestamp of the provider transaction (`txnDate` / `change.updatedAt` / op failure time) |
| `first_seen_at` / `last_seen_at` | First and latest sync observation timestamps |
| `summary_code` & `what_happened` | Reason code (e.g. `unmapped_invoice`, `targets_non_payable_invoice`, `over_application`, `locally_reversed`, `linked_adjustment_payment`, `pushed_payment_unapplied`, `drift_total_changed`, `external_voided`, `export_validation_failed`, etc.) + clear plain-language sentence |
| `impact` | Explicit operational effect (e.g., whether Alga applied payment or left AR unchanged, whether exported invoice succeeded) |
| `next_step` | Specific action guidance tailored to the reason code |
| `alga_client_id`, `client_name` | Known Alga client UUID and display name (when resolved from invoice/customer mapping); fallback `provider_customer_name` clearly labeled as provider-side name when unmapped |
| `alga_invoice_id`, `alga_invoice_number` | Known Alga invoice UUID and human invoice number (e.g. `INV-1042`) — never raw UUID as primary label |
| `alga_payment_id` | Known Alga payment UUID (when an Alga payment row exists) |
| `external_payment_id`, `payment_reference` | Provider payment ID (labeled separately as `QuickBooks Payment ID` / `Xero Payment ID`) and payment reference (`PaymentRefNum` / `Reference`) |
| `external_invoice_id`, `external_invoice_number` | Single or array (`unmapped_external_invoices: Array<{ external_invoice_id: string; external_invoice_number?: string | null }>`) — **strictly separates provider invoice ID from invoice number** |
| `amount_cents`, `currency_code` | Payment/invoice amount in minor units and ISO currency code (e.g. `totalCents`, `currency` from `NormalizedExternalPaymentPayload` / payload — never hardcoded `'USD'` when unknown; omit/show unavailable if missing) |
| `record_links` | Validated relative MSP links: `client_href` (`/msp/clients/<id>`), `invoice_href` (`/msp/invoices/<id>`), `batch_href` (`/msp/billing?tab=accounting-exports&batchId=<id>`), `settings_href` (`/msp/settings?tab=integrations&category=accounting&accounting_integration=<qbo\|xero>`) |

### 4.2 Enriching Payment & Sync Appliers

1. **`packages/types/src/interfaces/accountingExportAdapter.interfaces.ts` & Adapters (`quickBooksOnlineAdapter.ts`, `xeroAdapter.ts`):**
   - Extend `NormalizedExternalPaymentAllocation` with optional `externalInvoiceNumber?: string | null` (Xero already receives `record?.Invoice?.InvoiceNumber`; QBO `LinkedTxn` can include `TxnNum` if present, else `null`).
   - Extend `NormalizedExternalPaymentPayload` with optional `customerExternalId?: string | null` (`CustomerRef.value` in QBO, `Invoice.Contact.ContactID` in Xero) and `customerName?: string | null` (`CustomerRef.name` in QBO, `Invoice.Contact.Name` in Xero).
2. **`paymentApplier.ts` (`lines 184-213, 529-579, 666-697, 731-757`):**
   - Resolve client when known via `deps.ledger.findByExternalId('client', customerExternalId, deps.targetRealm)` -> `clients.client_name`, or for mapped-invoice exceptions (`targets_non_payable_invoice`, `over_application`, `locally_reversed`, `linked_adjustment_payment`) join `invoices` -> `clients` to attach `alga_invoice_number`, `alga_client_id`, `client_name`, `amount_cents`, `currency_code`.
   - Pass `adapter_type: deps.adapterType`, `direction: 'inbound'`, `occurred_at`, `external_payment_id`, `payment_reference`, `unmapped_external_invoices`, `amount_cents`, `currency_code`, `impact`, `next_step`, and `record_links`.
3. **Other Appliers (`paymentPushApplier.ts`, `driftDetector.ts`, `customerApplier.ts`, `creditApplicationApplier.ts`, `invoiceVoidApplier.ts`, `accountingSyncCycleService.ts`, `unsupportedOperations.ts`):**
   - Ensure all callers pass `adapter_type: deps.adapterType`, `direction`, `occurred_at`, `amount_cents`/`currency_code` (where applicable), `alga_invoice_number`/`client_name`, `impact`, `next_step`, and `record_links`.
   - Replace hardcoded `"QuickBooks"` in `customerApplier.ts:39` and `creditApplicationApplier.ts:174-278` with actual `providerLabel` derived from `deps.adapterType`.

### 4.3 Exception Detail Rendering & Form Definition

Replace the raw JSON dump in `accounting-sync-exception-form` with a structured, localized presentation:
1. **`WorkflowTaskSyncExceptionService`:** Stop writing `JSON.stringify(input.context, null, 2)` as the user-facing `details` text; instead keep `details` as a clean human-readable summary fallback (for REST/mobile consumers) and store structured fields in `context_data`.
2. **Dedicated Accounting Exception Detail Renderer in `ActivityDetailViewerDrawer` / `TaskDetails` (or enhanced `accounting-sync-exception-form` widget + migration):**
   - When `taskDetails.formId === 'accounting-sync-exception-form'` (or `systemTaskDefinitionTaskType` is in `ACCOUNTING_EXCEPTION_TASK_TYPES`), render a clean structured card above/inside the task form using localized labels (`msp/integrations` + `msp/user-activities` + `msp/workflows`) and `useFormatters()` (`formatDate`, `formatCurrency` using the task's `currency_code` — never hardcoding `"USD"`):
     - **Provider & Organization** badge (e.g. `QuickBooks` / `Xero` + org name/realm)
     - **What happened** (localized by `summary_code` with fallback to `what_happened`)
     - **Direction** (`Inbound (QuickBooks → Alga)` / `Outbound (Alga → Xero)`)
     - **Occurred / Last seen** (formatted date/time)
     - **Affected records** (strictly separating `QuickBooks Payment ID` / `Xero Payment ID`, `Payment reference`, `QuickBooks Invoice ID` / `Xero Invoice ID`, and `Invoice number` when present)
     - **Client** (clickable link to `/msp/clients/<id>` when known; provider customer name clearly marked when unmapped; hidden/omitted only if unknown)
     - **Amount & currency** (formatted currency when available)
     - **Impact** & **Next step**
     - **Action links** (`Open invoice`, `Open client`, `Open export batch`, `Open {{provider}} settings`) rendered only for valid resolved links.
   - Add a new migration in `ee/server/migrations/` (note: Pro/EE overlay rule — or `server/migrations` if updating the existing `accounting-sync-exception-form` row seeded by CE migration `20260611100200`) updating `accounting-sync-exception-form` fallback fields cleanly for REST/mobile consumers (Citus-safe, idempotent). *Check CE vs EE placement: since `20260611100200` is in `server/migrations`, keep any base system form-definition update idempotent and Citus-safe, while keeping accounting-exception UI rendering under EE (`ee/` or existing `@alga-psa/billing` / `ee/server/src/user-activities/`).*

### 4.4 Bell Notifications & Multi-Locale i18n

1. **`DefaultSyncNotificationService` (`packages/billing/src/services/accountingSync/syncNotificationService.ts`):**
   - Update interface & callers (`accountingSyncCycleService.ts`) to pass `adapterType: ConnectedAccountingAdapterType` (and `organisationName?: string | null`) into `notifyConnectionExpired`, `notifyTokenExpiring`, and `notifyNewExceptions`.
   - Fix `findAdminUserIds` to include `.where('roles.msp', true)`.
   - Never hardcode `"QuickBooks"` — resolve `providerLabel` (`QuickBooks` vs `Xero`) from `adapterType`.
   - **Localized bell notifications:**
     - Option A (preferred, matches existing `internalNotificationTemplates` architecture): Seed dedicated internal notification templates (`accounting-sync-new-exceptions`, `accounting-sync-connection-expired`, `accounting-sync-token-expiring`) across all 12 supported locales (`en, fr, es, de, nl, it, pl, pt, sv, af, xx, yy`) via migration using `upsertInternalTemplates.cjs`, with `{{providerName}}`, `{{organisation}}`, `{{count}}`, `{{daysLeft}}`, `{{detail}}` placeholders — so `createNotificationFromTemplateInternal` renders in each recipient's `getUserLocale()` automatically!
     - Also store structured `metadata` (`adapterType`, `realm`, `organisationName`, `count`, `link`) on the notification row so `NotificationItem.tsx` / `NotificationDetailView.tsx` can also format or link accurately.
2. **UI & i18n fixes:**
   - `QboSyncHealthPanel.tsx` & `server/public/locales/*/msp/integrations.json`: replace hardcoded `"Xero"` in `integrations.qbo.sync.outstandingItemsReconnect` with `{{provider}}` (`outstandingItemsReconnectProvider`).
   - `packages/core/src/lib/i18n/config.ts`: add `'msp/integrations'` to `ROUTE_NAMESPACES['/msp/user-activities']` (or place all exception viewer keys in `msp/user-activities` across all 12 locale files so `/msp/user-activities` and `QboSyncHealthPanel` both resolve translations cleanly with zero raw keys).
   - Update all 12 locale packs (`en, fr, es, de, nl, it, pl, pt, sv, af, xx, yy`) for any new translation keys.

---

## 5. Copy Rules for Unmapped Incoming Payments

For `accounting_sync_unmapped_payment` when `reason = 'unmapped_invoice'` (`paymentApplier.ts:559-579`):

- **Title:** `{{provider}} payment was not applied — referenced invoice is unmapped`
- **What happened:** `{{provider}} payment (Payment ID: {{externalPaymentId}}, Ref: {{paymentReference}}) references {{provider}} invoice ID {{externalInvoiceIdList}} (Invoice #{{externalInvoiceNumber}} when known), which is not mapped to any invoice in Alga.`
  - Note: Always label `{{provider}} Payment ID` and `{{provider}} Invoice ID` separately from `Invoice number` / `Payment reference`. Never present a provider internal ID as an invoice number.
- **Impact:** `Alga did not apply this payment to any invoice. No Alga payment record was created, and previously exported invoices were not affected.` (If `allocations.length > 0`, add: `Partial allocations on this payment were also held back so Alga and {{provider}} do not drift.`)
- **Next step:** `Check whether {{provider}} invoice ID {{externalInvoiceIdList}} belongs to an invoice intentionally managed only in {{provider}} (such as historical or out-of-scope billing), or corresponds to an Alga invoice that should be linked. If it is intentionally {{provider}}-only, dismiss or complete this task after confirming. If it should be tracked in Alga, link or map the invoice in Accounting settings first and run Sync now—do not manually record the same payment a second time in Alga if it will be synced.`
- **Guardrails (verified by unit/copy tests):**
  - Never state or imply that every unmatched payment is harmless or safe to ignore.
  - Never suggest recording the payment twice / manually re-entering it in Alga without linking/reconciliation checks.

---

## 6. Deduplication Across Repeated Syncs & Coordination with `e335db28`

### 6.1 Deduplication Fix in `WorkflowTaskSyncExceptionService`

1. **Scope `openTaskQuery` by provider + organization + dedupe key:**
   - Currently `openTaskQuery(type, entityType, entityId)` only matches `dedupe_key = "${entityType}:${entityId}"`.
   - Update `openTaskQuery` to match:
     - `task_definition_type = 'system'`
     - `system_task_definition_task_type = type`
     - `status IN OPEN_EXCEPTION_STATUSES`
     - `context_data->>'dedupe_key' = dedupeKey(entityType, entityId)`
     - AND when `adapter_type` / `realm` are supplied in `input.context`, scope by `adapter_type` and `realm` (including legacy fallback where `context_data->>'adapter_type' IS NULL` if `realm` matches, then stamping `adapter_type` on update).
   - This prevents Org A and Org B (or QBO and Xero) from colliding if they ever have the same external entity ID (e.g. `"1"`).
2. **Repeated syncs within overlap window / unchanged or updated payments:**
   - When an exception task is already open (`pending`, `claimed`, or `in_progress`), `createOrUpdate` updates `context_data` (preserving `first_seen_at` and refreshing `last_seen_at`), repairs `assigned_roles` if needed, and returns `{ created: false }`. `stats.exceptionsCreated` stays `0`, so no duplicate task and no repeat bell notification are created.
   - **Handling re-polled payments after manual dismissal/completion (overlap window):**
     - `accountingSyncCycleService.ts` (`line 61`) subtracts `CURSOR_OVERLAP_MS` (5 minutes) from `lastCursor`. If an operator dismisses/completes an unmapped-payment task and triggers Sync Now within 5 minutes, `fetchChanges` returns the same unchanged payment again.
     - Store `external_sync_token` / `external_updated_at` on `context_data`. Before inserting a brand-new row in `createOrUpdate` for an `external_payment` unmapped exception, check whether a `completed` / `cancelled` task with the same `(type, adapter_type, realm, dedupe_key)` already closed **that exact `external_sync_token`** (or `completed_at >= occurred_at` when no syncToken changed). If unchanged, return `{ created: false }` without creating a duplicate task; if the provider payment was genuinely modified later (`syncToken` or `updatedAt` advanced), create a new open task.
3. **Resolving on future mapping / sync:**
   - If the operator later links the invoice mapping or the payment is deleted in the provider (`change.deleted` or `allocations` all resolve cleanly on a subsequent sync cycle), `paymentApplier.ts` should call `deps.exceptions.resolve('accounting_sync_unmapped_payment', 'external_payment', change.externalId, ...)` (scoped to `adapter_type` + `realm`) so resolved exceptions automatically clear from both the count and User Activities!

### 6.2 Coordination with Task Lifecycle Work (`e335db28` / `ead48d2f` / `alga-2027-0003990`)

- **Preserve MSP Admin role targeting & sealing:** Keep `getAdminRole()` (`roles.msp = true AND LOWER(role_name) = 'admin'`), `SEALED_ROLES`, and `keepRoles` on transient lookup failures (`syncExceptionService.ts:55-77, 112-147`). Never revert to an unscoped `role_name = 'admin'` lookup or unassigned tasks.
- **Preserve ownership/claims on recurrence:** `createOrUpdate` updates only `context_data`, `updated_at`, and `assigned_roles` (when repairable) on existing open rows — it must **never** overwrite `status` (`claimed` stays `claimed`), `claimed_by`, `claimed_at`, or `assigned_users`.
- **Coordinate with `reopenUnsettledObservations` (`ee/server/src/lib/billing/accountingSync/adjustmentInboundEvidence.ts:73`):** Currently excludes `['pending', 'in_progress']`; ensure `'claimed'` is also excluded (`OPEN_EXCEPTION_STATUSES`) so reopening unsettled AlgaPay observations does not strip a user's active claim.
- **Preserve `resolve` scoping:** Scope `WorkflowTaskSyncExceptionService.resolve(...)` by `adapterType` / `targetRealm` when provided (with optional parameters for backwards compatibility) so resolving an entity in Org A never closes an exception for Org B.

---

## 7. Exact Files to Change & Order of Implementation

### Phase 1: Shared Scope & Access Contract
1. `shared/workflow/persistence/accountingExceptionScope.ts` *(new)* — canonical `ACCOUNTING_EXCEPTION_TASK_TYPES`, `OPEN_EXCEPTION_STATUSES`, `AccountingExceptionScopeFilter`, `applyAccountingExceptionScope(query, scope, subject?)`, and `buildAccountingExceptionsActivitiesHref(...)`.
2. `shared/workflow/persistence/index.ts` — export the new module.
3. `packages/types/src/interfaces/activity.interfaces.ts` — add `claimedBy`, `claimedAt`, `systemTaskType` to `WorkflowTaskActivity` (populated in `workflowTaskToActivity`), and add `taskScope`, `accountingProvider`, `accountingRealm` to `ActivityFilters`.

### Phase 2: Billing Exception Filing, Deduplication, Copy & Notifications
4. `packages/billing/src/services/accountingSync/syncExceptions.types.ts` — structured context fields (`adapter_type`, `realm`, `direction`, `occurred_at`, `what_happened`, `impact`, `next_step`, `amount_cents`, `currency_code`, `external_payment_id`, `payment_reference`, `unmapped_external_invoices`, `record_links`, etc.) and optional scope options on `countOpen`/`resolve`.
5. `packages/billing/src/services/accountingSync/syncExceptionService.ts` — use `applyAccountingExceptionScope` in `countOpen` (with optional `WorkflowTaskSubject`), scope `openTaskQuery` & `resolve` by `adapter_type` + `realm` (with legacy fallback), preserve `first_seen_at` & claims on recurrence, prevent overlap-window re-filing for unchanged dismissed versions, and store human-readable fallback `details`.
6. `packages/types/src/interfaces/accountingExportAdapter.interfaces.ts`, `packages/billing/src/adapters/accounting/quickBooksOnlineAdapter.ts`, `packages/billing/src/adapters/accounting/xeroAdapter.ts` — include `externalInvoiceNumber`, `customerExternalId`, `customerName` on `NormalizedExternalPaymentPayload` / allocations.
7. `packages/billing/src/services/accountingSync/paymentApplier.ts` — enrich all unmapped/skipped/over-applied/reversed payment exceptions with full required fields, separate provider IDs vs invoice numbers, client resolution when known, amount/currency, exact unmapped-payment copy + next step, and auto-resolve when previously unmapped payment is later applied or deleted.
8. `packages/billing/src/services/accountingSync/paymentPushApplier.ts`, `driftDetector.ts`, `customerApplier.ts`, `creditApplicationApplier.ts`, `invoiceVoidApplier.ts`, `accountingSyncCycleService.ts`, `unsupportedOperations.ts` — stamp `adapter_type`, `direction`, `occurred_at`, structured message fields, and replace hardcoded `"QuickBooks"` strings with actual `providerLabel`.
9. `ee/server/src/lib/billing/accountingSync/adjustmentReconciliation.ts` & `adjustmentInboundEvidence.ts` — ensure `'claimed'` is excluded in `reopenUnsettledObservations` (`OPEN_EXCEPTION_STATUSES`) and keep structured fields compatible.
10. `packages/billing/src/services/accountingSync/syncNotificationService.ts` & `accountingSyncCycleService.ts` — accept `adapterType` + `organisationName`, add `roles.msp = true` to `findAdminUserIds`, link `notifyNewExceptions` to `buildAccountingExceptionsActivitiesHref`, and emit localized templates with actual provider name.
11. `packages/billing/src/actions/accountingSyncActions.ts` — in `getAccountingSyncHealth`, resolve `WorkflowTaskSubject` + Xero realm aliases and pass `{ adapterType, targetRealm, realmAliases, subject }` to `countOpen`.

### Phase 3: User Activities Deep-Link, Filter Bypass & Drawer Lifecycle
12. `packages/user-activities/src/lib/activityBoardLink.ts` — export `buildAccountingExceptionsUrl` / `parseAccountingExceptionAddress` (or re-export from shared).
13. `packages/user-activities/src/lib/activityFilterValues.ts`, `packages/user-activities/src/hooks/useActivityFilterState.ts`, `packages/user-activities/src/hooks/useActivityListViews.ts` — parse `?scope=accounting-exceptions&provider=...&realm=...` into an ephemeral override that bypasses saved filters and default views without modifying saved preferences.
14. `packages/user-activities/src/components/UserActivitiesDashboard.tsx`, `packages/user-activities/src/components/ActivitiesDataTableSection.tsx`, `packages/user-activities/src/hooks/useActivitiesCache.ts` — force table view ephemerally, show scoped exception banner + clear-scope control, and ensure cache keys distinguish `taskScope`/`accountingProvider`/`accountingRealm`.
15. `ee/server/src/user-activities/workflowTasks.server.ts` & `packages/user-activities/src/actions/activityAggregationActions.ts` — apply `applyAccountingExceptionScope` when `filters.taskScope === 'accounting_exceptions'`, resolve `claimedByName` alongside `assignedToNames`, and populate `clientId`/`clientName` on workflow-task activities when present in `context_data`.
16. `packages/ui/src/context/ActivityCrossFeatureContext.tsx`, `packages/user-activities/src/client/workflow-tasks.tsx`, `ee/server/src/user-activities/workflowTasks.client.tsx`, `packages/user-activities/src/components/ActivityDetailViewerDrawer.tsx`, `packages/user-activities/src/components/ActivityActionMenu.tsx` — wire Claim / Unclaim / Dismiss / Complete in the drawer, display structured accounting-exception details (with formatted date, currency, separated provider IDs vs invoice numbers, impact, next step, and record links), refresh `ActivitiesCacheProvider`, and notify `QboSyncHealthPanel`.

### Phase 4: Health Panel, Migrations & Translations
17. `packages/billing/src/components/accounting/QboSyncHealthPanel.tsx` — link `Open exceptions` to `buildAccountingExceptionsUrl({ adapterType, targetRealm: defaultRealm })`, listen for `'accounting-exceptions-changed'` to refresh `loadHealth()`, and fix `outstandingItemsReconnect` to interpolate `{{provider}}`.
18. `server/migrations/<timestamp>_add_accounting_sync_notification_templates.cjs` *(new)* — seed localized `internal_notification_templates` (`accounting-sync-new-exceptions`, `accounting-sync-connection-expired`, `accounting-sync-token-expiring`) across all 12 supported locales (`upsertInternalTemplates.cjs`), and add corresponding subtypes/priorities if needed (Citus-safe).
19. `packages/core/src/lib/i18n/config.ts` & `server/public/locales/{en,fr,es,de,nl,it,pl,pt,sv,af,xx,yy}/msp/{integrations,user-activities,workflows}.json` — add any missing namespaces/keys across all 12 locales.

---

## 8. Out-of-Scope Items

- **Auto-creating or auto-linking Alga invoices from unmapped external payments:** Operators must decide whether an invoice is provider-only or should be linked; automatic invoice creation/linking could corrupt AR.
- **Database schema changes to `workflow_tasks`:** `assigned_users`, `assigned_roles`, `claimed_by`, `claimed_at`, `completed_by`, `context_data`, and `system_task_definition_task_type` already support all required scoping, ownership, and context without altering distributed table schemas.
- **Building a dedicated `/msp/workflow/tasks/[id]` page route:** Keeping task drilldown inside `/msp/user-activities` (drawer + scoped table) satisfies the single-place inbox model; only remove/fix the dead `ActivityActionMenu` link.
- **Mobile app changes (`ee/mobile`):** Out of scope for this web/server card unless a follow-up card targets mobile accounting-exception rendering.

---

## 9. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| **CE/EE boundary violation:** `@alga-psa/user-activities` and `@alga-psa/billing` must never import `ee/` modules directly (`alga-psa-dev`). | Place the pure SQL predicate and URL helper in `shared/workflow/persistence/` (like `workflowTaskAccess.ts`). Keep `workflowTasks.server.ts` and `workflowTasks.client.tsx` behind the existing `@alga-psa/user-activities/*` EE alias seams, and verify CE build (`npm run build:ce`) passes with CE stubs inert. |
| **Legacy open exceptions missing `adapter_type` in `context_data`:** Older rows only stored `realm`. | In `applyAccountingExceptionScope`, match `context_data->>'adapter_type' = adapterType` OR (`context_data->>'adapter_type' IS NULL` AND `context_data->>'realm' IN providerOwnedRealms`), and backfill `adapter_type` whenever `createOrUpdate` touches an existing row. |
| **Saved-filter / preference race on `/msp/user-activities`:** `useUserPreference` resolves asynchronously in two stages (`localStorage`, then server). | Treat `?scope=accounting-exceptions` as an `override` / `skipsStartView` state from render 1 (`isReady: true` immediately, like `initialOverride` in `useActivityFilterState.ts:177`), so saved preferences neither overwrite the drilldown nor get overwritten by it. |
| **Overlap-window re-filing after operator dismissal:** `CURSOR_OVERLAP_MS` (5 min) re-polls unchanged payments. | Store `external_sync_token` / `external_updated_at` in `context_data` and skip creating a new task when a completed/dismissed task already handled that exact `(adapter_type, realm, dedupe_key, sync_token)` version. |
| **Existing unit/contract test fragility:** `QboSyncHealthPanel.contract.test.tsx`, `accountingSyncCycleService.test.ts`, and `paymentApplier.test.ts` assert call signatures and strings. | Keep `countOpen(targetRealm)` backwards-compatible with string args, use `expect.objectContaining` for enriched `context`, and update notification/panel contract tests together with implementation. |

---

## 10. Verification & Test Plan

### 10.1 Unit & Component Tests
1. **`packages/billing/src/services/accountingSync/paymentApplier.test.ts`:**
   - Unmapped QBO & Xero incoming payments populate `adapter_type`, `direction: 'inbound'`, `occurred_at`, `external_payment_id`, `payment_reference`, `unmapped_external_invoices` (separating provider invoice ID from invoice number), `amount_cents`, `currency_code`, `client_name`/`alga_client_id` when customer is mapped, `impact`, and `next_step`.
   - Assert copy explicitly states Alga did not apply the payment, guides checking provider-only vs linking, never implies harmlessness, and never suggests double-recording.
   - Assert previously unmapped payment resolves its exception when later applied or deleted.
2. **`packages/billing/src/services/accountingSync/syncNotificationService.test.ts` *(new/extended)*:**
   - Verifies QBO vs Xero provider labels, `roles.msp = true` recipient filtering, and exact deep-link URL `/msp/user-activities?scope=accounting-exceptions&provider=...&realm=...`.
3. **`packages/billing/src/actions/accountingSyncActions.org.test.ts` & `packages/billing/src/components/accounting/QboSyncHealthPanel.contract.test.tsx`:**
   - `getAccountingSyncHealth` passes `adapterType`, `targetRealm`, `realmAliases`, and `WorkflowTaskSubject` to `countOpen`.
   - `QboSyncHealthPanel` renders scoped `href` for QBO and Xero, uses `{{provider}}` in `outstandingItemsReconnect`, and refreshes on `'accounting-exceptions-changed'`.
4. **`packages/user-activities/src/components/UserActivitiesDashboard.filters.test.tsx` & `UserActivitiesDashboard.views.test.tsx`:**
   - Opening `/msp/user-activities?scope=accounting-exceptions&provider=quickbooks_online&realm=r1` with unrelated saved `activitiesTableFilters` (`types: ['ticket']`, `clientIds: ['c1']`, `isClosed: true`, `search: 'unrelated'`) and a saved `defaultViewId` renders the scoped workflow-task query directly and never writes `activitiesTableFilters`, `activitiesAppliedListView`, or `activitiesDashboardViewMode`.
   - Clearing the exception scope restores the user's saved filters/view.

### 10.2 Real-Postgres Integration Tests
Extend `server/src/test/integration/api/workflowTaskSyncExceptions.test.ts` (or add `accountingExceptionDrilldown.integration.test.ts` alongside it):
1. **1 successful invoice export + 4 unmatched payments:**
   - Seed 1 exported/synced invoice + 4 incoming QBO payments referencing 4 distinct unmapped QBO invoice IDs (mix of known mapped client and unknown client, with amounts and currencies).
   - Run sync cycle -> verify exported invoice stays `synced`, `getAccountingSyncHealth` reports `openExceptions === 4`, 1 notification is created with `provider = QuickBooks` and scoped link, and `fetchUserActivitiesForApi` with that scoped filter returns the exact 4 tasks with all required fields.
2. **Repeated sync deduplication:**
   - Re-run the sync cycle twice (including within overlap window and with a `SyncToken` bump on one payment) -> `countOpen === 4`, `workflow_tasks` row count remains `4`, `stats.exceptionsCreated === 0`, no duplicate notification.
   - Dismiss 1 task and re-run within overlap window with unchanged `SyncToken` -> remains `3` (does not multiply).
3. **Claim & resolution lifecycle sync (count + list):**
   - Admin A claims task #1 (`claimTaskForApi`) -> `openExceptions` stays `4` (or `3`), User Activities shows task #1 as `claimed` by Admin A.
   - Admin A completes/dismisses task #2 -> `openExceptions` drops by `1` and User Activities list drops task #2 immediately.
   - Sync resolves task #3 -> `openExceptions` and User Activities list both drop by `1`.
4. **Two organizations + two providers + restricted users:**
   - Seed QBO Org 1 (4 exceptions), QBO Org 2 (1 exception using same external ID `"1"` as Org 1), and Xero Org 3 (2 exceptions). Verify counts and scoped User Activities lists are strictly isolated per `(provider, realm)` (`4`, `1`, `2`).
   - Verify restricted user with `accounting_integrations:catalog_read` (not in MSP Admin role) gets `openExceptions === 0` and User Activities list length `0`.
   - Verify restricted user directly assigned/reassigned to 1 task in Org 1 sees `1` in Org 1 and `0` in Org 2 on both `getAccountingSyncHealth` and User Activities.
   - Verify client user sees `0` / is refused.
5. **CE Edition Guard:**
   - Verify CE stub paths (`packages/user-activities/src/server/workflow-tasks.ts`, `packages/user-activities/src/client/workflow-tasks.tsx`) remain inert and `npm run build:ce` / CE unit tests pass.
