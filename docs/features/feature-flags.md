# Feature Flags Documentation

## Overview

AlgaPSA uses PostHog for feature flag management, allowing tenant-based feature control. Features can be enabled/disabled for specific tenants while showing an "Under Construction" placeholder for restricted users.

## Current Feature Flags

### Server tenant targeting (any flag)

Operators can target any flag to specific tenants with a runtime, server-only
environment variable, with no rebuild and no `NEXT_PUBLIC_*` value:

```
FEATURE_FLAG_TENANTS__<KEY>=<tenant-uuid>[,<tenant-uuid>...]
```

`<KEY>` is the flag key upper-cased with each run of non-alphanumeric characters
replaced by `_` (`contract-simulator` becomes `CONTRACT_SIMULATOR`).

- Unset: not targeted; PostHog (or the existing evaluator) decides.
- Set and valid: authoritative for that flag only. On for the listed tenants, off
  for every other tenant, and not openable by `DISABLE_FEATURE_FLAGS`.
- Set but empty or containing any malformed entry: off for everyone (the whole
  value is rejected, never partly applied). There is no wildcard.
- A tenant id is required; a user id is never treated as a tenant.

The same source is applied by `isFeatureFlagEnabled` (server admission, the
capability probe and the browser bootstrap) and by the `FeatureFlags` runtime
(direct callers and `/api/v1/feature-flags`), so they cannot disagree. It is
separate from the in-process `FeatureFlags.setOverride`, which is untenanted,
set from code and cannot be configured by an operator.

#### Co-managed review: no flag is needed

Co-managed shipped with 2.0 and reads no release flag. It admits on a durable
entitlement row and serves on durable participation, so the production review
needs no environment configuration:

1. Keep `FORCE_CAPABILITIES` unset (`co-managed:on` bypasses eligibility).
2. Seed the review fixtures (`scripts/dev/co-managed-fixtures`).

Oz (the fixture `admin_grant` entitlement) is admitted and served. Emerald and
Kansas (no entitlement, no relationship) see no co-managed UI. Existing
participants stay served whatever PostHog does; workers use participation and
never evaluate a flag.

Kill switch: `FORCE_CAPABILITIES=co-managed:off` closes admission and service for
every tenant and overrides entitlement and participation.

### 1. `billing-enabled`
Controls access to billing-related features across the application.

**Affected Areas:**
- **MSP Portal:**
  - Billing menu section in sidebar (shows construction icon when disabled)
  - Billing page at `/msp/billing`
  - Company Details - Billing, Billing Dashboard, and Tax Settings tabs
  - Settings - Tax tab
  - Settings - Invoice Settings tab (within Billing tab)
  
- **Client Portal:**
  - Billing menu item and page at `/client-portal/billing`

**Behavior:**
- When disabled: Shows construction placeholder image
- Navigation items remain visible but display placeholder content when accessed

### 2. `advanced-features-enabled`
Controls access to advanced/experimental features.

**Affected Areas:**
- **Automation Hub** - Menu section and all sub-items
  - Template Library
  - Workflows
  - Events Catalog
  - Logs & History
  
- **System Monitoring** - Menu section (redirects to `/msp/jobs`)
  - Job Monitoring
  
- **Settings - Integrations tab**

- **User Activities Dashboard - Workflow Tasks section** (hidden, no placeholder)

**Behavior:**
- Menu items show construction icon when disabled
- Pages/tabs show construction placeholder when accessed
- Workflow Tasks in User Activities are completely hidden

### 3. `email-configuration`
Controls access to email configuration settings.

**Affected Areas:**
- **Settings - General - Email tab**
  - Email provider configuration
  - Domain settings
  - Email settings management

**Behavior:**
- When disabled: Shows construction placeholder image
- Tab remains visible but displays placeholder content when accessed

### 4. `delegated-time-entry`
Controls access to the delegated time-entry UI (editing/viewing time sheets for other users) in the MSP portal.

**Affected Areas:**
- **MSP Portal:**
  - Time Entry page at `/msp/time-entry` (subject user selector)
  - Time Sheet pages at `/msp/time-entry/timesheet/:id` (delegation UI + ability to edit delegated sheets)

**Behavior:**
- When disabled: The UI only allows working with the current user's own time periods/time sheets (delegated sheets are shown as read-only if accessed directly).
- When enabled: Authorized users can select a subject user and edit/view that user's time sheets via the UI.

### 5. `email-logs`
Controls access to email log UI surfaces for outbound email auditing/debugging.

**Affected Areas:**
- **MSP Portal:**
  - System Monitor → Email Logs menu link
  - Email Logs page at `/msp/email-logs`
  - Ticket Details → Email Notifications section (per-ticket)

**Behavior:**
- When disabled: Email Logs page shows construction placeholder; navigation link and ticket section are hidden.

### 6. `knowledge-base`
Controls access to the Knowledge Base feature on both MSP and Client Portal.

**Affected Areas:**
- **MSP Portal:**
  - Documents → Knowledge Base sub-item in sidebar (hidden when disabled, Documents becomes a direct link)
  - Knowledge Base page at `/msp/knowledge-base`
  - Knowledge Base Review page at `/msp/knowledge-base/review`

- **Client Portal:**
  - Knowledge Base navigation link (hidden when disabled)
  - Knowledge Base page at `/client-portal/knowledge-base`

**Behavior:**
- When disabled: Navigation links are hidden; pages show construction placeholder if accessed directly.

### 7. `document-folder-templates`
Controls access to new document features: client portal documents, folder structure configuration, and share links.

**Affected Areas:**
- **Client Portal:**
  - Documents navigation link (hidden when disabled)
  - Documents page at `/client-portal/documents`

- **MSP Portal:**
  - Settings gear button on Documents page (hidden when disabled)
  - Document Templates Settings panel
  - Share button on document storage cards (hidden when disabled)
  - Share controls in document list view (hidden when disabled)

**Behavior:**
- When disabled: Client portal documents nav link is hidden (page shows construction placeholder if accessed directly). Folder templates config and share link UI are completely hidden.

### 8. `ai-assistant-activation`
Controls which tenants are allowed to enable the AI Assistant from Settings → Experimental Features.

**Affected Areas:**
- **MSP Portal:**
  - Settings → Experimental Features → AI Assistant toggle

**Behavior:**
- When disabled: The AI Assistant toggle is disabled and cannot be saved on for that tenant, even if the tenant previously had the experimental setting stored.
- When enabled: The tenant may turn on the existing `experimentalFeatures.aiAssistant` setting, which continues to gate Quick Ask, chat sidebar access, and AI chat APIs.

### 9. `quoting-enabled`
Controls access to the quoting functionality in the billing area.

**Affected Areas:**
- **MSP Portal:**
  - Billing sidebar: Quotes and Quote Layouts navigation items (hidden when disabled)
  - Billing dashboard: Quotes and Quote Layouts tabs (hidden when disabled)
  - Quote Approvals page at `/msp/quote-approvals` (shows construction placeholder when disabled)
  - Quote Layouts page at `/msp/quote-document-templates` (shows construction placeholder when disabled)
  - Billing Settings: Quoting tab with Quote Numbering settings (hidden when disabled)

**Behavior:**
- When disabled (default): Quote-related sidebar items and billing tabs are hidden. Standalone quote pages show construction placeholder if accessed directly.
- When enabled: Full quoting UI is accessible. Backend (models, actions, migrations) is always available regardless of flag state.

### 10. `service-requests`
Controls access to the new service request definition and client portal request-services UI.

**Affected Areas:**
- **MSP Portal:**
  - Service Requests sidebar navigation item (hidden when disabled)
  - Service Requests management page at `/msp/service-requests`
  - Service Request definition editor at `/msp/service-requests/:definitionId`

- **Client Portal:**
  - Request Services navigation link (hidden when disabled)
  - Request Services catalog page at `/client-portal/request-services`
  - Request Service detail/submit page at `/client-portal/request-services/:definitionId`
  - My Requests page at `/client-portal/request-services/my-requests`
  - Submission detail page at `/client-portal/request-services/my-requests/:submissionId`

**Behavior:**
- When disabled (default): MSP and client-portal navigation links are hidden. Direct page access shows the standard feature placeholder.
- When enabled: The full service request UI is accessible.
- Backend (tables, actions, provider execution, portal submission processing) remains active regardless of flag state.

### 11. `qbo-item-import`
Gates the QuickBooks Online Products & Services import (tenant-scoped for piloting).

**Affected Areas:**
- **MSP Portal:**
  - "Products & Services" step in the QuickBooks Reconciliation Wizard (Settings › Integrations › QuickBooks)
- **Server actions:** `previewQboItemImport` / `executeQboItemImport`

**Behavior:**
- When disabled: the wizard step is absent (the wizard renders its original three steps),
  and the server actions throw a typed "not enabled" error rather than silently succeeding.
- Ledger mappings written by a past import are never retroactively hidden — imported
  mappings remain valid and the export adapter keeps using them.
- Also gated by EE edition and billing/service RBAC (`billing_settings:read` for preview;
  `billing_settings:update` + `service:create` for execute).

### 12. `contract-simulator`
Controls discovery of the Contract Simulator while it is being rolled out.

**Affected Areas:**
- **MSP Portal:**
  - Contract Details → Simulate tab

**Behavior:**
- When disabled (default): The Simulate tab and its content are not rendered. A direct
  `contractView=simulator` selection falls back to Overview and removes only that query
  parameter.
- When enabled: The Simulate tab is available subject to its existing edition and tier checks.
- Simulator routes, APIs, server actions, and all other entry points remain unchanged. This
  flag controls only the Contract Details tab and is not an authorization boundary.

### 13. `asset-checkout`
Controls the asset checkout and check-in UI rollout across MSP and client-portal asset surfaces.

**Affected Areas:**
- **MSP Portal (Asset Detail `/msp/assets/[asset_id]`):**
  - Identity tile **Owner**, **Held by**, and **Physical location** rows (replacing `AssetAssigneeRow` and the legacy `Location` row):
    - **Owner** (`asset-bento-owner`): owning client link/drawer trigger, or MSP owner indicator for MSP-owned assets
    - **Held by** (`AssetHolderRow`): holder chip, expected check-in date, overdue badge, acceptance badge, and Check out / Check in dialogs
    - **Physical location** (`asset-bento-physical-location`): derived from an open MSP custody episode (stock location + bin, or With vendor) with an In custody indicator, falling back to the asset's location when not in custody
  - Checkouts history panel (`AssetCheckoutsPanel`) displaying the asset's checkout ledger
  - Requested checkouts (S25): a **Requested** badge on the Held by row and in the Checkouts panel, with **Approve** / **Reject** (Reject asks for a note) for an approver, and a "Requested, awaiting approval" state for the requester; a rejected request shows a **Rejected** badge with the approver and the reason in the Checkouts panel
  - Strict custody (S25, only when the tenant's `strict_custody` setting is on): **Request check-in** for the user holding a checkout, and "Check-in requested by X" with a **Check in** button for an approver
  - **Internal** holder group (S25) in the Check out dialog and the asset form / quick-add Held by field for MSP-owned assets: one picker for MSP users and contacts of the tenant's own company
  - **Email the holder** checkbox in the Check out and Check in dialogs (holder receipt emails; see Behavior)
  - **Requires acceptance** switch in the Check out dialog (contact and user holders only; defaults from the tenant's `default_requires_acceptance`), and **Resend** / **Mark accepted** (a small dialog with a required note) on the Held by row while acceptance is pending or declined (S31)
- **Client Portal (My equipment `/client-portal/equipment`, S39):**
  - The **My equipment** page and its sidebar nav item (next to **My devices**): pending acceptances with **Accept** / **Decline** at the top, then the assets, license seats and accessories the signed-in contact holds
- **MSP Portal (Settings → Assets `/msp/settings/assets`):**
  - Checkout settings section (`AssetCheckoutSettings`) for configuring default checkout period, reminder lead time, acceptance default, holder email switches, effective-holder notification, and the versioned acceptance agreement
- **Holder field and chip surfaces (S37):**
  - Full asset form (`AssetForm`) and quick-add (`QuickAddAsset`): the "Assigned to" contact picker becomes a "Held by" field (`AssetHolderField` / `HolderPicker`) covering contact, user, location, asset and client holders
  - Asset drawer (`AssetDetailDrawerClient`): the "Assigned to" row becomes a "Held by" row rendering `CheckoutHolderChip`
  - Client Assets tab (`MspClientAssets`): the "Assigned to" column becomes "Held by" and renders `CheckoutHolderChip` (names resolved by `listAssets`)
  - Contact page Equipment section (`ContactAssetsSection` → `HolderEquipmentSection`): held-asset rows show `CheckoutHolderChip` for the direct holder (the contact itself, or the held-via asset)
- **MSP asset list (`/msp/assets`, `AssetDashboardClient`, S36):**
  - **Held by** and **Due** columns replace the optional **Assigned to** column. Held by renders `CheckoutHolderChip` for every holder kind (contact, user, location, asset, client) plus the acceptance badge; an asset holder also shows its effective contact (the engine-maintained `assets.contact_name_id`, resolved through asset-holder chains). Due shows the open checkout's expected check-in with an **Overdue** badge, using the shared S28 rule (`isCheckoutOverdue`) in the tenant timezone
  - Filters for **holder kind**, **overdue** and **acceptance state**, applied server-side through `listAssets`
  - Bulk **Check out** (the shared `CheckOutDialog`, all holder kinds, one client per selection) and bulk **Check in** replace bulk **Assign to contact**
- **Checkout ledger (Assets → Checkouts `/msp/assets/checkouts`, S38):**
  - **Checkouts** entry in the Assets sidebar menu (`SidebarWithFeatureFlags`) and the `MspCheckoutLedger` screen (`CheckoutLedger`): a DataTable over the `checkouts` ledger with filters for item kind, holder kind, client (the standard client picker), status (open, overdue, closed), acceptance state and a checked-out date range; server-side paging and sorting; item, holder, client and checked-out-by shown as display names only
  - **Export CSV** button: downloads the filtered ledger (`checkouts-YYYY-MM-DD.csv`)
- **Requesting equipment through service requests (S41):**
  - **Requestable** toggle in the asset form (`AssetForm`, client-owned assets only) and in the product inventory settings (`QuickAddProduct`, for products with an Accessory or Consumable role)
  - **Equipment** field type in the service-request form builder palette (`FormBuilder`)
  - **Check out to requester** option in the answer-mapping destination picker (`AnswerMappingSection`)
  - Portal and MSP "submit on behalf" forms, and the submit paths behind them, for a form that already holds an Equipment field

**Behavior:**
- When disabled (default, and while loading): The asset detail page renders the existing `AssetAssigneeRow` (Assign UI) and legacy `Location` row unchanged, and omits the `Owner`, `Physical location`, and Checkouts panel surfaces; `/msp/settings/assets` omits the Checkout settings section.
- When enabled: The asset detail page renders the three distinct Identity tile rows (`Owner`, `Held by` via `AssetHolderRow` supporting Contact, User, Location, and Asset holders with Check out / Check in dialogs, and `Physical location`) plus the `AssetCheckoutsPanel` ledger view; `/msp/settings/assets` shows the Checkout settings section.
- Holder receipt emails (Check out / Check in dialogs): the **Email the holder** checkbox is reachable only through `AssetHolderRow`, so with the flag off no dialog opens, no caller passes `notifyHolder`, and no receipt is sent. With the flag on it shows only when the matching tenant setting (`email_holders_on_checkout` / `email_holders_on_checkin`) is on and the holder is a contact or user, or an asset holder when `notify_effective_holder` is on (the receipt then goes to the asset chain's effective contact). Location holders have no effective contact, so they never get the checkbox or a receipt. It defaults on for contact holders and off otherwise. The dialog sends `notifyHolder`, which the `assetEmailSubscriber` honours only for `ASSET_CHECKED_OUT` / `ASSET_CHECKED_IN` on asset items, using the `Checkout Receipt` / `Check-in Receipt` templates (tenant `tenant_email_templates` overrides win). The payload field is optional, so API, RMM, import, bulk, loaner and license paths never send mail regardless of flag state.
- Bootstrapped server-side in `server/src/app/layout.tsx` via `evaluateFeatureFlag('asset-checkout', { tenantId })` so `FEATURE_FLAG_TENANTS__ASSET_CHECKOUT` and PostHog tenant targeting take effect on first paint without rebuilding the client bundle.
- Form and quick-add (S37): When enabled, saving the holder field checks the asset out through the checkout engine (`checkOutAsset` with source `manual`). On edit, a changed holder is a transfer and a cleared holder is a check-in; an unchanged holder makes no call. `contact_name_id` and `setAssetAssignee` are never written from these forms. When disabled, the contact picker and the `contact_name_id` payload are unchanged.
- Drawer, client Assets tab and contact page (S37): When enabled, the holder renders as `CheckoutHolderChip` for every holder kind. When disabled, the existing "Assigned to" text and `contact_name` are unchanged.
- Requested checkouts and strict custody (S25): the controls live inside `AssetHolderRow` and `AssetCheckoutsPanel`, so they exist only with the flag on. With the flag off, none of them render and the asset detail page is unchanged. With the flag on, `getAssetCheckouts` returns a `viewer` block (`user_id`, `can_approve`, `strict_custody`) derived from the session, and the UI uses it only to show or hide controls. The server actions (`approveAssetCheckout`, `rejectAssetCheckout`, `requestAssetCheckin`, `checkInAsset`) remain the authority on permission and separation of duties. Approve and Reject show only to a user holding `asset_checkout:approve` who is neither the requester nor the user holder; the requester sees the pending state; anyone else sees the badge only. Request check-in and the approver's Check in button appear only while `strict_custody` is on. With it on, the holder's own Check in / Transfer buttons are hidden (the engine refuses them), and while a check-in request is pending a user without the approve permission cannot close the checkout. With it off, the holder row is exactly as in S13/S24.
- Internal holder group (S25): `HolderPicker` takes an opt-in `showInternal` prop, set only by `CheckOutDialog` (via `AssetHolderRow`) and `AssetHolderField`, all flagged surfaces, and only for MSP-owned items. Picking an MSP user or an own-company contact (`tenant_companies.is_default`) resolves to the existing holder kinds `user` or `contact`; no new holder kind exists. The license seat dialog and every other `HolderPicker` caller are unchanged.
- Checkout acceptance (S31): the **Requires acceptance** switch lives in `CheckOutDialog` and **Resend** / **Mark accepted** in `AssetHolderRow`; both also read the flag, so with it off neither renders and the dialog and row are exactly as before. With it on, the switch shows only for contact and user holders on the default asset flow (not on the license or other `onConfirm` flows) and the dialog sends `requiresAcceptance`. Resend and Mark accepted show only to a user whose `viewer.can_approve` is true, because `resendAssetCheckoutAcceptance` and `markAssetCheckoutAccepted` require `asset_checkout:approve` plus record-level read and update on the asset. Resend revokes the live link (`superseded`) and emails the recipient a fresh one. Mark accepted records an `msp_marked` decision with the note and the acting user as signer. A declined checkout stays open. The server side is not flagged: `checkOut` with `requiresAcceptance` (contact or user holders only; other holder kinds ignore it and stay `not_required`), the decision function `recordCheckoutAcceptanceDecision`, the `CHECKOUT_ACCEPTED` / `CHECKOUT_DECLINED` events and `checkout.accepted` / `checkout.declined` webhooks, and the decline in-app notification to the user who did the checkout (`asset-checkout-declined`), which is not flag-gated server-side because a decline can only exist on a checkout created with `requiresAcceptance`. The overdue in-app notification (`asset-checkout-overdue`, from `ASSET_CHECKIN_DUE` in the `overdue` phase) **is** flag-gated: `handleCheckinDueOverdue` evaluates `asset-checkout` for the tenant and creates nothing when it is off, or when evaluation is unavailable or fails (treated as off). With the flag off, due-dated loaners emit `ASSET_CHECKIN_DUE` as before and no bell notification is created, so flag-off tenants see no change. With it on, the user who did the checkout gets the overdue notification.
- Acceptance email, public page and receipt (S33): a checkout whose acceptance is pending emails the holder an `/accept/<token>` link (template `asset-acceptance-request`, subtype "Acceptance Request"); the MSP **Resend** action emails a fresh link and revokes the old one. The email is sent whenever an acceptance request is pending, independent of the receipt switches (`email_holders_on_checkout`, `notifyHolder`), and still respects the tenant's notification settings and the "Acceptance Request" subtype gate. The public `/accept/[token]` page (and its `POST /api/accept/[token]/decision`) is session-less and is deliberately **not** PostHog-gated, since it has no user context: it is reachable only through a link produced by the flagged checkout flow, so with the flag off no request exists and no email or link is produced. It shows only the items (name and tag), the agreement snapshot and the holder's name; accepting records a typed name, declining requires a comment. An accepted decision files a stamped receipt PDF as a document on the asset and the holder (best-effort; a PDF failure never undoes the acceptance).
- Check-in reminder and overdue emails (S34): the `assetEmailSubscriber` also handles `ASSET_CHECKIN_DUE` (phases `reminder` and `overdue`; `due` sends nothing; assets only) and re-checks `asset-checkout` server-side. Flag off: no reminder or overdue holder emails. Flag on: they are sent when the tenant enabled holder emails (`email_holders_on_checkout`), to the same holders as receipts, using the `Check-in Reminder` / `Checkout Overdue` templates; stale or closed checkouts send nothing.
- My equipment (S39): the route `/client-portal/equipment` renders inside `FeatureFlagPageWrapper` (`asset-checkout`) and the sidebar item reads `useFeatureFlag('asset-checkout')`. With the flag off the item is absent, the route renders the feature placeholder instead of the page, and **My devices** and the rest of the portal are exactly as before. With it on, the page lists everything the signed-in contact holds, directly or effectively (a dock out to their laptop), plus MSP-owned loaners checked out to them, as assets, license seats and accessories, each with its due date (`expected_checkin_at`, overdue derived, never stored) and acceptance state. Open checkouts with `acceptance_state = pending` whose holder is the signed-in contact sit in a section at the top with **Accept** (typed signer name) and **Decline** (comment); both show the agreement text from the request and send back its hash, and record a decision with `method: 'portal'` through `recordCheckoutAcceptanceDecision` (which publishes `CHECKOUT_ACCEPTED` / `CHECKOUT_DECLINED`; the page emits nothing itself). Visibility follows the contact's portal `asset_scope`: **contact scope** sees the contact's own holdings plus their reports-to subtree (`resolveVisibleContactIds`); **client scope** sees every contact of the client, and also items held by the client's **locations** and by the **client** itself. Location-held items are therefore visible to client scope only (PRD open question 3); contact-scope users never see them. Nobody sees another client's items, with one exception: an MSP-owned loaner (`assets.ownership = 'msp'`, `assets.client_id` unchanged) is shown when its open checkout, directly or through an asset chain, is held by a contact the user may see (PRD A6/H1); location and client holders never admit foreign assets. Only the contact themself can decide: a pending checkout held by a reports-to contact or a location is listed nowhere for deciding, and deciding it (or any unknown, already-decided or other-tenant checkout) returns the same not-found error. Responses are an allow-list of names, due date and state; cost, order number, product keys and raw ids are never sent. The server actions `getMyEquipment` and `decideMyCheckoutAcceptance` are **not flagged**, consistent with S31: they are portal-only (MSP users are rejected), derive the contact from the session, and nothing links to them with the flag off. `loadHolderEquipment` gained an additive `client` holder kind for this page; `getHolderEquipment` and the MSP equipment sheet still reject it.
- Backend checkout tables (including `asset_checkout_settings`), engine, server actions, and derived asset API fields (`owner`, `holder`, and `physical_location` on `GET /api/v1/assets`, `GET /api/v1/assets/{id}`, `getAsset`, and `getAssetDetailBundle`) remain active regardless of flag state.
- Equipment requests (S41): The migration adds `assets.requestable` (default `false`), and `product_inventory_settings.requestable` already existed; both are readable and writable through actions regardless of flag state, and always default to `false`. With the flag off the Requestable toggles, the Equipment palette entry and the **Check out to requester** option do not render, and `AssetForm` never sends `requestable`, so existing forms, builders and mappings behave as before. With it on, an Equipment field offers the signed-in requester's own client's requestable assets (available when not held and with no open or requested checkout) and requestable accessory/consumable products (available quantity = on hand less reserved and held across the client's own stock pools), each shown by name with its availability. Submitting re-validates the answer on the server (tenant and client scoped, still requestable, still available); the **Check out to requester** destination re-validates again when the mapping runs, then calls the engine's `checkOut` with `requested: true`, `source: 'request'` and the requester contact as holder, so nothing is held and no stock moves until an approver opens it through the S25 approve path. Rejecting it leaves the item available. A form that was published with an Equipment field while the flag is on and is viewed with the flag off **drops that field**: the portal and on-behalf forms do not render it, it is not required or validated, no answer to it is stored, and the destination refuses to run. Turning the flag back on restores the field with no republish. Surveys never offer the field.
- S37 also adds `holder_name` and `holder_client_id` to `listAssets` rows and `holder_kind`, `holder_id`, `holder_name` and `holder_client_id` to held-asset rows of `getHolderEquipment`; these are returned regardless of flag state.
- Checkout ledger (S38): flag off (default, and while loading): the **Checkouts** menu entry is removed from the Assets submenu (`SidebarWithFeatureFlags` checks `useFeatureFlag('asset-checkout', { defaultValue: false })`, the same pattern as `alga-pay`), and `/msp/assets/checkouts` renders only the feature placeholder (`FeatureFlagPageWrapper` in `MspCheckoutLedger`), so the ledger component is never mounted and no ledger action is called; every other Assets entry and page is unchanged. Flag on: the menu entry shows, and the screen lists every checkout the user may see. Overdue means exactly what it means in the REST list and the asset list (`openCheckoutOverdueSql` / `isCheckoutOverdue`, in the tenant's timezone). The filters are S35's, shared through `applyCheckoutLedgerFilters` (`shared/models/checkoutLedgerFilters.ts`), so `GET /api/v1/checkouts` and the screen cannot disagree. The CSV exports the currently filtered set (not one page), with a human-readable header row, display names and `YYYY-MM-DD` dates, and no id columns or UUIDs; it is capped at 5,000 rows (newest first by the chosen sort) and the user is told when the cap cut the set. The actions behind the screen, `listCheckoutLedger` and `exportCheckoutLedger` (`packages/assets/src/actions/checkoutLedgerActions.ts`), are **not** flag-gated, like S35's REST endpoints: they need `asset:read`, `license:read` or `inventory:read` (only those item kinds are listed), authorize each row (assets through the asset read kernel, products through the client scope), and reject client-portal users. Only the screen, its route and its menu entry are flagged. With `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=asset-checkout:true` the screen and menu entry show locally; the route is not blocked server-side, because the flag is read in the client like the rest of the MSP surfaces.
- Checkout ledger command palette (S38): the command palette (`CommandPalette`) reads `asset-checkout` too and omits the **Checkouts** navigation result (`/msp/assets/checkouts`) with the flag off; with it on the result is offered.
- Asset list (S36): when disabled (default, and while loading) the list keeps the optional **Assigned to** column, its filters, and bulk **Assign to contact**, and sends no checkout filter params; **Held by**, **Due**, the three filters and bulk **Check out** / **Check in** are not offered (the column keys are absent from the column chooser and saved views drop them). When enabled, Held by and Due are shown by default (Assigned to leaves the column chooser), the filters appear, and the bulk bar offers Check out and Check in instead of Assign. Bulk actions run the checkout engine once per asset on the server (`bulkCheckOutAssets`, `bulkCheckInAssets`), so each asset keeps the single-asset rules: `asset:update` plus record scope, holder scope, already-out, holder/client match, separation of duties and strict custody. Results use the usual success / partial-failure toasts, and failed assets stay selected. Bulk Check in skips assets with no open checkout; bulk never sends holder receipt emails. The acceptance filter reads `checkouts.acceptance_state` of the open checkout (the S1 ledger column); until S31 produces `pending` / `accepted` / `declined` values, only `not_required` matches.
- The listAssets filters `holder_kind`, `checkout_overdue` and `checkout_acceptance_state`, and the read-only `open_checkout` field on list rows, are backend additions that are active regardless of flag state; with no filter set the result is unchanged apart from the extra field.
- Client portal checkout ledger (S40, F067): a read-only **Checkouts** page at `/client-portal/checkouts` (`ClientCheckoutLedgerPage`, registered in `productSurfaceRegistry` next to `/client-portal/devices`) lists the portal client's open, overdue and closed checkouts of assets, license seats and products, with status and item-type filters and server-side paging. It has no edit, check-in or other mutation control. Only portal users whose effective asset scope is `client` (client admins are always `client`) can reach it. Flag off (default, unavailable or failed evaluation): the sidebar has no **Checkouts** item and is unchanged, `/client-portal/checkouts` redirects to the dashboard, and the server action `listClientCheckoutLedger` denies with the same permission error it gives a contact-scope user, so the backend is hidden too. Flag on: client-scope users see the nav item (`useFeatureFlag('asset-checkout')` plus `hasClientAssetScope` from `checkClientPortalPermissions`) and the page; contact-scope users get neither the item nor data. Rows are the checkouts whose owning `client_id` is the portal client, plus checkouts whose holder belongs to it (a contact or location of the client, the client itself, or an asset it owns), which covers MSP-owned loaners lent to the client's people; another client's rows are never returned. Each row is an explicit allowlist (item kind, name and asset tag or SKU, quantity, holder kind and name, checked-out / expected / checked-in dates, state, `is_overdue` from the S35 overdue helpers, acceptance state, source). Commercial fields (purchase cost and currency, license cost and purchase fields, product cost and pricing), license keys, MSP user ids and names (an MSP technician holder shows by kind only), `legacy_assignment_id`, `origin_stock_location_id` and the internal notes are never selected or returned. Requested and rejected checkouts are not listed. The S35 REST endpoints are unchanged.

### 14. `alga-pay`
Controls access to the AlgaPay payment connection and collection integration across Essentials (CE) and Pro (EE).

**Affected Areas:**
- **MSP Portal:**
  - Billing sidebar → Invoicing → Payments link (`/msp/billing?tab=payments`, hidden when disabled or when user lacks any operational AlgaPay/billing permission: `algapay:manage_connection`, `algapay:refund`, `algapay:withdraw`, `invoice:read`, or `billing:read`)
  - Billing dashboard → Payments tab (`/msp/billing?tab=payments`, hidden when disabled; direct navigation falls back to the default billing tab without rendering any AlgaPay UI). When enabled, authorized billing staff (including `msp:Finance`) see **Sync Health & Operational Alerts**, **Collections & Payment States** (upcoming, pending ACH with dunning/checkout suppressed, settled, failed with recovery context, returned, disputed, refunded, separate fee totals, and permission-gated Refund/Withdraw modals), **Payouts** (list + detail drawer with gross/fee/net and linked readable invoices/clients), and **Manual Review Queue** (quarantined discrepancies with append-only resolution history and Resolve dialog); **Connection Management** remains strictly gated to `algapay:manage_connection`
  - Invoice preview panel (`packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx`, `AlgaPayDelegationStatusBanner.tsx` & `AlgaPayInvoiceTimelinePanel.tsx`): shows the AlgaPay provisioning-pending notice with a Retry button (`retryAlgaPayInvoicePaymentLinkAction`), the AlgaPay Collection status banner (effective vs. pending balance, active attempt reservation holds, outside-payment reconciliation notices, authority expiry, and permission-gated status refresh / reconcile / renew / withdraw controls), and the chronological **AlgaPay Payment Activity & Timeline** panel (delegation, delivery, attempt reservations, pending ACH without dunning, settled/failed/returned/refunded payments, disputes with evidence deadlines, separate fees, linked payouts, discrepancies/resolution history, inline alerts, and permission-gated full/partial Refund dialog) only when `alga-pay` is enabled and the invoice has an AlgaPay delegation
  - Send Invoice Email dialog (`packages/billing/src/components/billing-dashboard/invoicing/SendInvoiceEmailDialog.tsx`): shows the Delivery Method selector (`automatic`, `local`, `delegated`, `nonpayment`) and surfaces structured delivery incompatibility refusals only when `alga-pay` is enabled
  - Client billing profiles (`packages/clients/src/components/clients/ClientBillingProfiles.tsx` & `AlgaPayBillingProfileAutopay.tsx`): renders the profile-scoped AlgaPay saved-method & autopay card (masked method, consent status, approval cap, schedule timing + advance notice, next scheduled attempt, hosted setup/management session link, policy updates, and consent revocation) for profiles without an existing direct-provider mandate only when `alga-pay` is enabled
- **Client Portal:**
  - Billing overview & Payment Methods tab (`packages/client-portal/src/components/billing/BillingOverview.tsx`, `PaymentMethodsTab.tsx`, `AlgaPayPaymentMethodsPanel.tsx`): enables the Payment Methods tab on Essentials (CE) and Pro (EE) when AlgaPay payer controls are available, rendering profile-scoped AlgaPay saved-method & autopay controls (hosted setup/management launch, masked method, consent status, approval cap, schedule timing & advance notice, next attempt, policy updates, and consent revocation) for permitted profiles without an existing direct-provider mandate while leaving existing direct-provider controls untouched
  - Refunds and credit, read-only (`packages/client-portal/src/components/billing/ClientCreditCard.tsx`, `InvoiceCreditHistory.tsx`; `actions/client-portal-actions/clientCreditActions.ts`; `packages/billing/src/lib/clientCreditView.ts`; `shared/billingClients/clientCreditProjection.ts`): available credit per billing profile and currency, non-expiring refund credit apart from expiring credit, held balances, repayment amounts due, paged history, and, once refund records exist on a permitted profile, related records on source and consuming invoices
  - Billing-profile access to invoices and invoice documents: the portal invoice actions, billing's portal-callable invoice readers, `account.getInvoices`, the dashboard's recent-invoice activity, the Documents list and folders, and document download, view, preview, thumbnail and content routes (`shared/billingClients/portalInvoiceScope.ts`, `shared/lib/invoiceDocumentAuthorization.ts`)
  - Invoices tab (`packages/client-portal/src/components/billing/InvoicesTab.tsx`): displays upcoming AlgaPay autopay schedule notices, above-cap approval badges, explicit **Approve automatic payment** controls (scoped to exact invoice revision, amount, and currency), and hosted payment links when `alga-pay` is enabled
- **Billing contact email:**
  - Refund and refund-credit notices (`packages/billing/src/services/algapay/adjustmentNoticeIntents.ts`, `server/src/lib/notifications/algapayAdjustmentNotices.ts`, job `algapay-adjustment-notices`, template `algapay-adjustment-notice`, notification subtype **Refund and Credit Updates**)
- **Server Actions & Read/Write Seams:**
  - `packages/billing/src/actions/algapayConnectionActions.ts` (`startAlgaPayConnectionAction`, `pollAlgaPayConnectionAction`, `getAlgaPayConnectionStatusAction`, `refreshAlgaPayConnectionAction`, `reauthorizeAlgaPayConnectionAction`, `revokeAlgaPayConnectionAction`, `retryAlgaPayRemoteRevokeAction`, `listAlgaPayMerchantMappingsAction`, `setDefaultAlgaPayMerchantAction`, `initiateAlgaPayTransferAction`, `reconcileAlgaPayTransferAction`)
  - `packages/billing/src/actions/algapayDelegationActions.ts` (`getAlgaPayInvoiceDelegationStatusAction`, `withdrawAlgaPayInvoiceDelegationAction`, `renewAlgaPayInvoiceDelegationAction`, `refreshAlgaPayInvoiceDelegationStatusAction`, `acknowledgeAlgaPayDelegationReconciliationAction`, hardened with `createClientScopeContext` MSP client-boundary checks)
  - `packages/billing/src/actions/algapayOperationsActions.ts` (`getAlgaPayOperationsOverviewAction`, `getAlgaPayInvoiceTimelineAction`, `resolveAlgaPayReviewDiscrepancyAction`, `refundAlgaPayPaymentAction`) & `packages/billing/src/services/algapay/operationsReadModel.ts` + `refundHandlers.ts` (`refund.create` -> `POST /v1/refunds` outbox handler registered in both `outboundRegistry.ts` and `syncRegistry.ts`)
  - `packages/client-portal/src/actions/client-portal-actions/clientAlgaPayActions.ts` (`getClientPortalAlgaPayOverviewAction`, `startClientPortalAlgaPayPayerSessionAction`, `updateClientPortalAlgaPayAutopayPolicyAction`, `approveClientPortalAlgaPayAboveCapInvoiceAction`, `revokeClientPortalAlgaPayAuthorizationAction`)
  - `packages/clients/src/actions/algapayBillingProfileActions.ts` (`getMspAlgaPayBillingProfileAutopayAction`, `startMspAlgaPayPayerSessionAction`, `updateMspAlgaPayAutopayPolicyAction`, `revokeMspAlgaPayAuthorizationAction`)
  - `packages/billing/src/services/algapay/payerAutopayService.ts` & `authorizationHandlers.ts` (profile-scoped AlgaPay authorization persistence, hosted payer session creation, cap/schedule/advance-notice policy updates, exact-revision/amount/currency above-cap approvals, consent revocation, and `authorization.created` / `authorization.revoked` / `authorization.revoke` sync handlers)
  - `packages/billing/src/services/algapay/delegationMutationGuard.ts` & `delegationMutationHandlers.ts` (single canonical transactional mutation guard wired across credit, void, unfinalize, manual edit, hard delete, outside payment, payment reversal/refund, REST/bulk, inbound webhook, and tax-source paths; plus `payment_request.amend`, `payment_request.withdraw`, `payment_request.renew`, and `payment_request.read_status` outbox handlers)
  - `packages/billing/src/services/algapay/moneyPostingHandlers.ts` (S11 financial event handlers for `payment.processing`, `payment.succeeded`, `payment.failed`, `payment.returned`, `refund.succeeded`, `refund.failed`, `dispute.opened`, `dispute.resolved`, `payout.paid`, `payout.failed`, plus `reconcileMoneyFromSnapshot` for `snapshot.transactions` and `snapshot.reversals`, durable fee/payout/dispute/discrepancy persistence, single-emission post-commit workflow events, and accounting sync push with echo suppression)
  - `packages/billing/src/lib/payments/paymentSources.ts`, `invoiceVoidCore.ts`, `invoicePaymentActions.ts`, `recordExternalPayment.ts`, `paymentPushApplier.ts`, `paymentApplier.ts` (`'algapay'` payment source kind, non-payable completed payment preservation, self-guard opt-out, deferred post-commit effects, and QBO/Xero echo suppression)
  - Pending ACH suppression across `hostedLinkResolver.ts` (`isAlgaPayPaymentPending` / `hasAlgaPayPendingPayment`), `invoicePaymentLinkActions.ts`, `payLinkResolver.ts`, `paymentActions.ts`, `clientPaymentActions.ts`, `invoiceEmailLinkContext.ts`, `invoiceJobActions.ts`, `invoiceEmailHandler.ts`, `delegationMutationGuard.ts` / `InvoiceService.ts`, and `AutopayService.ts`
  - `packages/billing/src/actions/invoiceModification.ts` (`finalizeInvoiceWithKnex` atomic delegation intent + outbox enqueue for eligible positive finalized invoices)
  - `packages/billing/src/actions/invoiceJobActions.ts` (`sendInvoiceEmailAction`, `scheduleInvoiceEmailAction`) & `server/src/lib/jobs/handlers/invoiceEmailHandler.ts` (`InvoiceEmailHandler`): shared S8 invoice delivery routing, one-owner-per-communication tracking (`algapay_delivery_records`), ambiguous-timeout `GET /v1/deliveries/{send_reference}` recovery, acknowledgement-gated document publication, and outbound delivery/status reporting (`POST /v1/payment-requests/{id}/deliveries`, `PATCH /v1/deliveries/{send_reference}`)
  - `server/src/app/api/email/webhooks/resend/route.ts`: forwards local `email.delivered`, `email.bounced`, `email.soft_bounced`, and `email.delivery_delayed` feedback to `reportLocalInvoiceDeliveryStatus` only when `alga-pay` is enabled
  - `packages/billing/src/actions/invoiceEmailLinkContext.ts` (`getInvoiceEmailLinkContext` returning stored `hosted_url` independent of any public PSA origin, or `paymentLinkPending: true` while provisioning lags)
  - `packages/billing/src/actions/invoicePaymentLinkActions.ts` (`getInvoicePaymentLinkAction` returning stored `hosted_url` or `algapay-provisioning-pending`; `retryAlgaPayInvoicePaymentLinkAction` nudging pending outbox dispatch)
  - `packages/billing/src/actions/payLinkResolver.ts` (`resolvePayLink` safely redirecting to stored `hosted_url` or returning `unavailable` while pending without calling direct Stripe)
  - `packages/billing/src/actions/paymentActions.ts` & `packages/client-portal/src/actions/clientPaymentActions.ts` (returning stored `hosted_url` or retryable `algapay_provisioning_pending` for AlgaPay-owned invoices on CE and EE without requiring a public PSA origin)

**Behavior:**
- S12 verifies the collectible balance before offering checkout, sending reminders or authorizing automatic payment. An eligible fully credited invoice, including a published online prepayment, settles with zero cash. Direct receipts show recorded net payments and applied credit separately and omit payment links. Checkout pauses when collection ownership cannot be verified. Disabling the flag restores legacy invoice status rules and blocks new delegation admission. Existing commands, payment outcomes and reconciliation continue after rollback.
- With the flag on, a processing direct debit or a direct checkout awaiting settlement suppresses payment links and reminders, including for invoices without a delegation. Collection resumes after definitive failure or verified settlement when a positive balance remains.
- An existing AlgaPay payment awaiting local posting blocks credit application even if a request status refresh reports a partial settlement. The hold also applies after flag rollback. Once PSA posts the payment, credits can apply to the verified remainder.
- When enabled, direct Stripe Checkout and saved-method debits coordinate with credit application through invoice-scoped holds. Checkout replacement requires provider closure. Definitive asynchronous Checkout failure restores collection of the current balance. Stripe refund webhooks refresh delegated balances and invalidate prior links. Uncertain outcomes stay held for reconciliation. Existing queued email behavior is preserved when the flag is disabled.
- Turning off the flag preserves outstanding Checkout claims and refund reconciliation. Later cumulative Stripe refund snapshots for the same guarded payment continue to post only the unrecorded delta. Direct collection on a previously delegated invoice still checks the current balance and unresolved AlgaPay attempts. Existing customers use this flag, and changing it gives PSA no confirmation that a previously opened AlgaPay session closed. Release remains blocked until the provider confirms cancellation or checks current request authority, revision and collectible amount when authorizing an already-open session. See the [AlgaPay operator runbook](../operations/algapay-operator-runbook.md#algapay-hosted-checkout-after-credit-or-rollback).
- With the flag enabled, eligible invoices wait for automatic credit resolution before AlgaPay publishes a payment request or schedules automatic collection. The first request uses the balance after credits and net recorded payments. If automatic application is disabled, AlgaPay publishes the existing balance. A zero balance creates no request. Invoice emails that display an amount wait for credit resolution, then use the balance after credits and net payments. The scheduled AlgaPay sync job retries unsuccessful resolution.
- With the flag disabled, new finalizations use the usual billing credit policy and create no AlgaPay publication intent. The sync job continues recovering intents accepted while the flag was enabled.
- If collection ownership cannot be read, Checkout and automatic charges wait for a successful lookup. Autopay preparation, listing and the fallback payment email wait with them. This applies to every invoice, and protects existing holds after the flag is turned off.
- Apart from that lookup block, turning the flag off leaves autopay and Checkout behaving as they did before AlgaPay for an ordinary invoice. An ordinary invoice has no AlgaPay delegation, credit hold or credit-resolution history, guarded or legacy credit-expiration link, recovery Checkout, or reserved or pending autopay submission. Autopay charges it even on a worker with no edition configured. A search for a lost charge acts on the first PaymentIntent Stripe returns, and a link expires when no payment provider is configured. The protected invoices above keep their holds.
- With the flag off, once Stripe confirms expiration of an ordinary Checkout session that no collection guard covers, AlgaPSA can replace the link even if the session has a PaymentIntent. With the flag on, or for a guarded session, replacement waits for verified provider closure. Invoices with an accepted credit hold or recorded credit resolution still require a verified outcome for the exact session. A successful payment keeps collection blocked until its matching invoice payment posts. This protection continues after flag rollback.
- Credit recovery can retain an existing direct autopay authorization. Ordinary eligibility still applies and a later enrollment does not authorize an older invoice. Revocation or reauthorization invalidates a captured authorization, even when the customer reuses the same card.
- Recovery applies credit and cancels the unsent AlgaPay intent if direct collection takes precedence. If recovery releases the net amount to AlgaPay, later mandate enrollment alone leaves the request with AlgaPay. An outstanding direct attempt or Checkout session retains direct ownership, including while Stripe expiration is unconfirmed or a confirmed Checkout payment is still posting. After credit recovery, Stripe Checkout creation and direct autopay share an invoice lock and record ownership before submitting to Stripe. Both wait for successful Checkout payments to post before offering collection on the remaining balance. These protections survive flag rollback.
- Both Stripe payment webhook routes request redelivery while the exact Checkout session has an unresolved expiration and the invoice has a credit hold or recorded credit resolution. This continues after flag rollback. Ordinary Stripe expiration processing failures are acknowledged with HTTP 200 and `processed: false`.
- Queued email batches that encounter a hold resume from completed deliveries in the same job, including after flag rollback. When a bank payment supersedes the hold, Job History shows why the email was skipped.
- Apply the EE autopay submission migration before deploying the EE server and Temporal worker. After credit recovery, the worker can resume a debit recorded as ready to submit. Once it begins submission, the invoice stays protected until Stripe confirms the outcome.

- Default is off (`'alga-pay': false` in `DEFAULT_BOOLEAN_FLAGS`).
- Bootstrapped server-side in `server/src/lib/feature-flags/rootFeatureFlagBootstrap.ts` via `evaluateFeatureFlag('alga-pay', { tenantId })` so `FEATURE_FLAG_TENANTS__ALGA_PAY`, `DISABLE_FEATURE_FLAGS`, and PostHog tenant targeting take effect on first paint without rebuilding the client bundle, while still honoring `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=alga-pay:true` in `useFeatureFlag`.
- When disabled (default): The Billing → Payments sidebar link and tab are hidden, direct `/msp/billing?tab=payments` requests fall through to the default Billing tab without rendering any AlgaPay content, and every AlgaPay connection, delegation, staff operations/refund/review-queue, client-portal payer, and MSP billing-profile autopay server action refuses before checking permissions or touching persistence. The Client Portal Payment Methods tab, Invoices tab, and MSP Client Billing Profiles render zero AlgaPay UI and fire zero AlgaPay server calls, preserving exact pre-S13 direct-provider and non-autopay behavior. The Invoice Preview Panel renders zero AlgaPay collection banners or timelines and fires zero AlgaPay delegation or timeline queries. `finalizeInvoiceWithKnex` creates zero `algapay_invoice_delegations` and zero `algapay_command_outbox` rows, and email/copy-link/pay-link/client-portal surfaces preserve exact pre-S7 behavior (portal-only or `online-payments-off` for delegated rows; never exposing AlgaPay URLs or retry controls). `SendInvoiceEmailDialog` omits the Delivery Method selector, and both `sendInvoiceEmailAction` and `InvoiceEmailHandler` execute the exact pre-S8 local send path (zero `algapay_delivery_records` written, zero AlgaPay delivery calls, Resend webhook AlgaPay status reporting is a no-op). Ordinary invoices without an unresolved collection claim retain their legacy delivery and collection behavior. The sync engine, money posting handlers, and mutation guard continue to reconcile obligations from existing connections and delegations, without creating new delegations or exposing UI surfaces.
- When enabled: Users with operational billing/AlgaPay permissions (`algapay:manage_connection`, `algapay:refund`, `algapay:withdraw`, `invoice:read`, or `billing:read`) can access Billing → Payments in both Essentials (CE) and Pro (EE) to monitor sync health, operational alerts, collections (upcoming, pending ACH without dunning, settled, failed/returned recovery, disputes, refunds, separate fee totals), merchant payouts with linked invoice detail, and the manual review queue with immutable resolution history, and execute permissioned refunds (`algapay:refund`) and withdrawals (`algapay:withdraw`) audited with initiator and reason while enforcing tenant and client-scope boundaries server-side. Connection management (onboarding, fees/capabilities review, default merchant switching, transfer/reconciliation, and disconnect) remains strictly gated to `algapay:manage_connection`. Users without any of those permissions do not see the sidebar link and see an access-denied notice if navigating directly to `/msp/billing?tab=payments`. Finalizing an eligible positive invoice evaluates MSP → client → billing profile → invoice preferences, capabilities, currency, and granular data-sharing consent, atomically recording one delegation and one publication intent with zero remote calls inside the transaction (and wiring `collection.mode: 'automatic'`, `authorization_reference`, and `scheduled_for` when the profile holds an active AlgaPay authorization). Once published by the outbound sync engine, email, copy-link, `/pay/<token>`, and client portal surfaces return the stored revocable `hosted_url` independent of any public PSA origin (enforcing billing-profile permissions server-side for portal users), or surface a clear pending/payment-pending/expired/withdrawal-pending/reconciliation-required state without ever substituting a direct Stripe session. Permitted client-portal payers and authorized MSP staff (`billing:read` / `billing:update`) can manage saved payment methods and autopay consent strictly on AlgaPay's hosted payer surface (no card/bank credentials ever enter PSA), configure per-profile approval caps, schedule timing (`due_date` vs `finalization`), and advance notice days, approve individual above-cap invoices for their exact revision/amount/currency (invalidated automatically on invoice amendment or withdrawal), and revoke consent immediately (deferring subsequent fresh or replayed automatic debit confirmations with zero reservations). Existing direct-provider Stripe mandates remain pinned to `direct` with their controls intact and never overlap with AlgaPay. Interactive (`sendInvoiceEmailAction`), scheduled/batch (`InvoiceEmailHandler`), and automatic invoice sends evaluate the shared S8 delivery policy (`automatic`, `local`, `delegated`, `nonpayment`), preferring a configured local sender, falling back to authorized AlgaPay delegated delivery when local mail is absent and capabilities/sharing consent allow (surfacing structured incompatibilities such as `pdf_transfer_prohibited` before dispatch), enforcing one owner per communication with stable `send_reference` across retries vs. fresh `send_reference` + incremented `resend_count` on intentional resend, checking `GET /v1/deliveries/{send_reference}` before any retry/fallback on ambiguous timeouts, publishing client portal documents only after acknowledgement, and syncing `delivered`/`bounced`/`delayed` statuses bidirectionally with AlgaPay. Every mutation path on a delegated invoice runs through the single canonical guard: active attempt reservations block conflicting edits/credits/voids/unfinalizes/reversals while real outside payments are accepted immediately, flagged on mismatch, and hold authority renewal until reconciled; compatible balance changes enqueue `PATCH` with `If-Match`; voids, full credits, and unfinalizes queue `/withdraw` with `If-Match`; and staff inspecting a delegated invoice see effective vs. pending balance alongside permission-gated refresh, reconcile, renew, and withdraw controls. Incoming AlgaPay money events and snapshot repairs settle and reverse gross receivables at most once via `recordExternalPayment` / `reverseExternalPayment` (deduplicated by transaction and allocation IDs), record processing/return/payout fees separately, preserve immutable correction history referencing `original_transaction_id`, suppress reminders/overdue transitions/competing checkout while ACH is pending, export cleanly to connected QBO/Xero without echo, emit single post-commit workflow events, and quarantine currency, identity, balance, overpayment, non-payable, and over-reversal conflicts in `algapay_reconciliation_discrepancies` with append-only history. Existing EE direct Stripe payment settings (`/msp/settings/billing?tab=payments`) remain untouched.

- With `alga-pay` enabled, `refundAlgaPayPaymentAction` enforces the shared compensation cap under the same settlement locks as adjustment submissions. It counts posted reversals, pending refunds, adjustment reservations and issued credit, including credit already spent. Staff can use the existing refund action while adjustment discovery is disabled. Confirmed legacy refunds reverse payment and reopen the invoice.
- With `alga-pay` disabled, the refund action refuses new requests before checking permissions or writing an outbox command. The sync engine continues to process accepted commands and financial outcomes.
- Refunds made outside Alga, flag on: a confirmed refund that matches no adjustment leg and no refund command is posted as a payment reversal once, with no price reduction, credit note or credit. The same transaction opens a review item, and collection on the invoice is held until finance resolves it: no payment link, checkout, reminder, direct or AlgaPay autopay, attempt confirmation, or publish, amend, renew or repayment release sent to AlgaPay. The balance still shows. Refunds that would take a payment's reversals, refund credit and outstanding refunds past its amount are posted and flagged `reversal_mismatch`. Failed payments, ACH returns, lost disputes and Alga's own refunds are unchanged. See [the operator runbook](../operations/algapay-operator-runbook.md#refunds-made-outside-alga).
- Refunds made outside Alga, flag off: the reversal posts as before, with no new review item or hold, and the headroom check counts posted reversals only. The one exception is a refund that an unacknowledged refund command claimed while the flag was on: if that command later fails or names another refund, the classification is finished and the review item and hold are added even though the flag is now off.
- Refunds made outside Alga, flag lookup outage: `alga-pay` distinguishes a lookup failure from a flag evaluated off or an installation without PostHog configured. When a flag lookup fails, unmatched and provisional-legacy succeeded refunds are deferred in `algapay_transaction_identities` without posting the reversal yet, so the invoice balance does not reopen unheld. Deferred refunds wait without a time limit, and Alga logs a warning once any refund has waited at least 1 hour. When the lookup works again, `runConnectionSync` replays them automatically so each refund is recorded once, with a review item and collection hold when `alga-pay` is on or normally without a hold when it is off. Installations where PostHog is not configured are not treated as an outage and post refunds immediately as flag-off.
- Turning the flag off keeps holds that already exist. The review queue and its resolve action are flag-gated, so a held invoice stays uncollectible until the flag is turned on again and the item is resolved.
- Resuming online payment after finance releases an outside refund (`payment_request.resume_after_external_refund`): resolving the last open `external_refund:*` review item on a collectible invoice with a positive balance queues one durable resume command (and dispatches it best-effort) to adopt a matching live request or replace the old request with a fresh **manual** payment request for the live remaining `balance_due` (credit may be applied while the outside-refund hold is open so the resumed request collects only the net balance; if credited to zero, resolving the hold queues withdrawal of any still-live remote payment request via `payment_request.withdraw`, or queues nothing when the remote request is already terminal). If `alga-pay` is turned off (or flag lookup fails) after queueing: before the replacement request body is saved on the command, the handler defers until the flag is enabled again; once the request body has been saved, the handler finishes activating (or revoking) it so no orphan remote payment request is left behind. Staff acknowledgement (`acknowledgeAlgaPayDelegationReconciliationAction`) recovers parked resume commands and invoices released prior to automatic resume without undoing deliberate staff withdrawals; system releases for Alga's own refunds never trigger resume.

- Client portal refunds and credit with `alga-pay` enabled: a billing contact sees balances, history and repayment amounts only for billing profiles they may view, never summed across currencies. A contact restricted to some profiles gets a sibling profile's invoice, or a document filed against it, exactly as a missing one, even when another association would grant the document. Invoices and ordinary credits without a profile count as the default profile. The card states whether credit is applied automatically or by the provider's staff, names no target invoice and offers no allocation. Rows carry an explicit allowlist: no staff reasons or notes, provider errors, remote ids or metadata. Payment methods are named only as original card, original bank account or original payment method. The dashboard's pending-invoice count, shown to contacts with `billing:read`, counts only invoices on permitted profiles. The per-invoice refunds and credit section appears only when a refund record exists on a profile the contact may view (a sibling profile's refunds do not reveal it); ordinary credit events are then listed on the invoice too. MSP users are unaffected.
- Billing contact notices. Their purpose is to tell each authorised billing contact once, in their language, when a refund or credit adjustment changes: refund pending, funds returned, credit available, a part not completed, refund credit used or restored, amount due again, and payment requested after staff release it. The notice is recorded in the transaction that commits the change, with no mail or network call, and a job sends it afterwards and retries on its own (8 attempts over about 22 hours). One notice exists per adjustment, state and recipient. Changes committed together or co-pending for the same billing profile and currency when the notice job runs share one message, and a claim that has since been overtaken is not sent. Recipients are the billing contact of the adjustment's billing profile and that profile's saved invoice copy recipients, rechecked at send time; an active portal user whose access is limited to other profiles is excluded. Ordinary credit, the older refund button and refunds made outside Alga create no adjustment, so they send nothing. Delivery is at least once: a crash after the mail provider accepts a message and before that is recorded repeats the message.
- Notices with `alga-pay` enabled: pending notices are sent. With it disabled: nothing is sent, and the job marks what is waiting as withheld for good, so enabling the flag later releases no backlog. When the flag cannot be read: nothing is sent or discarded, and the job tries again on its next run. A notice recorded during such an outage is sent if the flag then reads enabled. Closing `alga-pay-adjustments` stops new adjustments only; accepted work still notifies. No other client email changes with the flag.
- With `alga-pay` disabled, unresolved or failing to evaluate: the portal shows the previous available-credit card and history, makes no refund or credit-view calls, and applies no billing-profile restriction to invoice lists, the dashboard's pending-invoice count, invoice details, credits or invoice documents beyond what it applied before. The new read actions refuse.

#### `alga-pay-adjustments`

The MSP invoice payment timeline and Billing → Payments → Collections share a **Refund or issue credit** dialog. It previews and confirms ordinary refunds, non-expiring credit, split adjustments, and refunds that restore an amount due. The receipt shows reserved and fulfilled effects from the adjustment ledger.

The dialog requires a resolved, enabled `alga-pay` flag and server admission under the existing `alga-pay-adjustments` decision. Admission defaults to closed. Missing or unavailable server evaluations and `DISABLE_FEATURE_FLAGS=true` close admission. When admission is closed, both surfaces retain the existing permission-gated refund dialog. If the eligibility check fails to load, retry it from the same screen. When `alga-pay` is off or unresolved, the surfaces expose no new adjustment controls. Discovery, quote, and submission enforce staff permissions and source scope. Cash requires `algapay:refund`, credit requires `credit:create`, and split requires both.

Match the payment reference in the adjustment dialog to the same reference in the settled payment row. AlgaPay v1 settlement records supply the payment method type. The dialog indicates when historical masked details are unavailable.

When an authorized receipt confirms completion, the dialog keeps it in view and retires its submission key. The next adjustment uses a fresh key. While `alga-pay` is enabled, authorized saved receipts remain available after closing the dialog or starting another adjustment, even if discovery fails or admission closes. When a submission has an unknown outcome, review the original payment, mode and amounts before retrying. The retry checks for a receipt first and keeps the original submission key for that mode. Collections shows receipts for the selected transaction. Submission-key lookup and refresh require an enabled, resolved server evaluation of `alga-pay` for the authenticated tenant and staff user. They read the authorized ledger record without submitting an adjustment. Adjustment-ID recovery and processing accepted work retain their existing authorization.

**Repayment refunds on a partly paid invoice.** When the AlgaPay request is still open, Alga closes it before sending the refund. It takes the repayment hold (no payment links, reminders, renewals, amendments or automatic debits), withdraws the request, confirms that it is closed, and then sends the refund once. A payment already in progress is never cancelled: Alga waits, then reads the request again. A new repayment is refused unless the connection has `payment_requests:read` and `payment_requests:write`.

While the refund has not been sent, the staff invoice view and the adjustment receipt show the amount, the reason and whether staff must act. The client portal does not show it.

| Reason shown | Meaning | Staff must act |
|---|---|---|
| Queued | Accepted and not yet attempted | No |
| Closing the old request | Close requested, not yet confirmed | No |
| Payment in progress | Alga waits for that payment to finish | No |
| Request does not match | The AlgaPay request does not match the invoice; nothing is withdrawn or sent | Yes |
| Close not permitted | The connection lacks permission, or AlgaPay refused | Yes |
| Connection unavailable | AlgaPay cannot be reached or the connection is unusable | Only if the connection must be fixed |
| Refund failed | AlgaPay confirmed the failure; the invoice stays held | Yes: retry, or release collection |
| Needs review | The command stopped, or an earlier release is unresolved | Yes |

After a confirmed refund failure, staff can retry the refund or release collection of the unchanged balance. An unknown or parked refund result does not allow release.

Conditions for switching on partly paid repayment refunds (the flag opens all adjustment modes together):

- The automatic close is merged and deployed.
- Live AlgaPay is confirmed to withdraw a partly paid request, and to refund a payment whose request is withdrawn. Only the emulator has shown this.
- Staff have a screen for releasing collection (S27/S28). The server action exists; no screen calls it yet.

### 15. `ticket-conversations`
Rollout flag for the `ticket-conversations` capability (see [Capabilities](#capabilities)), which
has the same name. It replaces the 2.0 release flag `release-v2-0-feature`, which nothing reads any
more, so tenants targeted by that flag are not admitted. Create the flag in PostHog before enabling
the first tenant; until then the capability stays closed.

**Affected Areas:**
- **Capability `ticket-conversations`:** flag term of the admission decision. Every tenant is
  eligible, so the flag alone admits new conversations. A tenant with at least one `conversations`
  row continues to be served after rollout is disabled.
- **Workflow Designer and Events Catalog:** `TICKET_CONVERSATION_MESSAGE_ADDED` is visible when
  the tenant can start new conversations or is still served because it has stored conversations.
- **Ticket screen (Entry, embedded drawers and Grid):** uses the server's capability decision. The
  navigator lists only readable conversations alongside Ticket and the read-only All activity view.
  Named conversations show the viewer's unread count and personal draft marker, plus the shared Done
  state. Opening a named conversation acknowledges the messages shown there. Readers can follow or
  unfollow, and technicians with conversation write access can mark it Done or reopen it. Selecting
  Ticket opens the existing stream and composer without an unread count.
  All activity orders authorized messages and replies chronologically and labels their sources. It
  leaves unread state unchanged. Reply opens the source at the original message. Standalone
  conversation and message links support reload, Back and Forward. Drawers keep selection in memory.
  Unavailable conversation and message links show the same message and offer a return to the ticket.
  Served tenants get an advisory warning during ticket closure when the technician can read
  open email conversations on that ticket. The warning lookup runs only during closure and never
  delays or blocks the ticket write.
- **Message sharing** is available in Community and Enterprise editions. Choose Share to prepare
  a private, editable draft for a writable destination on the same ticket. Select the files to copy and confirm before replacing
  a saved draft. Use **Insert prepared draft** in the ticket stream. The composer asks separately
  before replacing unsent editor text. After an immediate Post or Send, the composer consumes the
  inserted revision and publishes its selected files. Scheduling queues only the text and keeps
  the prepared draft and its files private.
  With rollout admitted, readers can download a published copy from a main-stream comment they
  can read. Source links appear only when the technician can also read the source. Disabling
  rollout hides sharing and prepared-draft controls and skips share-detail requests.
- **Named conversation composer:** selecting an `internal` named conversation shows its messages
  under a heading that names it, its audience and its kind. Technicians who may post there can post,
  reply, mention people who can read it, attach and download files, and edit, delete and react to
  messages. Unsent text and files are saved as a personal draft that survives switching
  conversations and reload. Without permission to post, or on a read-only screen, there is no
  composer. Files are downloaded from `/api/conversation-files/{fileId}`, which needs an internal
  session (no API keys) and returns the same HTTP 404 for a denied and a missing file.
- **Email conversations (Pro):** with the flag on, New conversation offers the Email kind when the
  server reports that this technician can create one: Pro tier, an available reply matcher, a staff
  user of the ticket's tenant with write access. It asks for a mailbox and a subject, and says why
  when no mailbox can receive replies. The email composer has To and Cc, suggests reply-all from the
  latest accepted reply, labels addresses not yet on a sent email as New, takes a plain-text body and
  files, and autosaves. Review shows the envelope the server will send; Send confirms it. Each sent
  message shows queued, sending, sent, failed or unknown. A technician decides whether to send a
  failed or unknown email again (an unknown one first warns of a duplicate), or not to resend an
  unknown one so that later emails stop waiting. The duplicate warning stays for as long as any
  attempt of a message has an unknown outcome, even after a later attempt definitely failed. Nothing
  retries by itself. An email conversation is a Share destination while the flag is on: the prepared
  text and copied files are reviewed and sent like any other draft, and the sent message records
  where they came from, visible to those who can read the source. Seat technicians read
  Shared IT email conversations with no composer, decisions, Mark done or share destination.
  Community has none of these screens. With the flag off, stored email conversations are still read,
  written, sent and retried; creating one is closed. Below the Pro tier they are read-only.
  `FORCE_CAPABILITIES=ticket-conversations:off` hides them with the other conversation controls.
- **Ticket REST API:** API-key callers can list, create and read named conversations under
  `/api/v1/tickets/{id}/conversations` and post internal messages or replies under
  `/api/v1/tickets/{id}/conversations/{conversationId}/messages`. The key must belong to an internal
  user with ticket and audience access. Seat technicians can use a mobile session key for eligible
  Shared IT conversations on their own client’s tickets.
- **Board settings (Enterprise, Pro tier):** **Apply the reopen policy to email conversations**
  is available to board administrators while the capability admits new use and the kill switch
  is inactive. The option defaults to off and applies only when the board also reopens closed
  tickets on inbound replies. The saved preference is kept when the board's master switch is off.

**Behavior:**
- When disabled (default): creation is closed. Tenants without named conversations see the native
  ticket screen without the navigator, the All activity read, or conversation URL selection. There
  is no named composer, and the browser does not request the named list, drafts or files.
  The capability probe and all four
  REST operations return HTTP 404 for a tenant with no stored conversations.
- When enabled: `ticket-conversations` is admitted for the tenant (`admitted: true`, and
  `served: true` once it has a conversation). New conversation appears on tickets where the server
  returns a permitted audience for the technician, and `TICKET_CONVERSATION_MESSAGE_ADDED` appears
  in the workflow designer and event catalog. Before the first conversation is created, an admitted
  tenant can list conversations via REST and gets an empty list. Sharing requests begin only
  once the current ticket has a named conversation the technician can read.
- Turning the flag off stops creation and hides creation controls. A tenant with stored
  conversations remains served: the navigator, All activity, direct links, named conversation
  composer and drafts, file downloads, attention controls and close warning stay available within
  the technician's permissions. Share, Insert prepared draft and source links are hidden, and
  the ticket screen skips their requests. Saved drafts remain available when the flag returns.
  REST callers can still list, read and post, and their workflow
  event remains in the catalog and event history. With the flag off and no stored conversations,
  all four REST operations return HTTP 404 and the workflow event stays hidden.
- With rollout off, board settings hide the option even for tenants still served because they
  have stored conversations. Board actions and REST ignore the field and retain its saved value
  while rollout is off, the kill switch is active, or the edition or tier is ineligible. While
  admitted, eligible board administrators can save either boolean value through settings or REST.
- **Ask AI** appears in writable internal conversations in Pro when the flag is enabled,
  AI Assistant is enabled for the workspace, and a provider is available. Turning off
  the flag removes Ask AI while existing conversations continue to be served.
- **Synthesize** is available in Pro on tickets with a readable named conversation when
  the technician has ticket write access, AI Assistant is enabled, and a provider is
  available. Choose a writable destination before generating a private draft from the
  full source. Replacing a saved draft requires confirmation for its current revision.
  **Insert prepared draft** in the ticket stream asks separately before replacing unsent
  editor text. Turning off the flag hides Synthesize and rejects new requests.
- `FORCE_CAPABILITIES=ticket-conversations:off` closes admission and continued service regardless of
  the flag or stored conversations: it hides the conversation controls and close warning, stops
  navigator, activity, attention and warning reads, disables conversation link resolution, removes
  the named conversation composer, returns HTTP 404 for conversation file downloads, and hides the
  workflow event and its schema from the catalog and event history. Delivery pauses with pending
  intents retained. All four REST operations return HTTP 404. Stored data is retained.
- Pro parts (email conversations, held-reply release, AI) are also closed by edition and tier:
  `isTicketConversationsProAvailable(tenantId)` from `@alga-psa/licensing` is `false` on Community
  and below Pro. It does not read the flag, and the flag does not open it.

### 16. `marketplace-core`
Controls access and rollout for Enterprise Edition (Pro) Marketplace & Subscription Core user-facing surfaces, including Integration Settings source sync health and the Billing actionable issue queue (S16), Workflow Designer / Events Catalog triggers for marketplace reconciliation issues (S14) and subscription renewal/cancellation lead windows (S15), and the optional customer-safe invoice licence breakdown on PDFs, previews, custom templates, and the Client Portal (S18).

**Affected Areas:**
- **MSP Portal (Enterprise Edition only):**
  - **Settings → Integrations → Marketplace category** (`/msp/settings/integrations?category=marketplace`): connection setup against registered marketplace providers (using tenant-scoped secret references only), per-connection and per-source sync health, last successful sync, coverage/period covered, stale-data diagnostics, failed staged pages & row rejections, affected binding counts, retry controls, and authenticated run/page/observation inspection.
  - **Billing sidebar → Issue Queue link** (`/msp/billing?tab=marketplace-issues`, hidden when disabled, in Community Edition, or when user lacks `billing:read` / `invoice:read`).
  - **Billing dashboard → Issue Queue tab** (`/msp/billing?tab=marketplace-issues`): reconciliation issues and open unmapped/ambiguous mapping reviews comparing procurement, assignment/usage, contracted, and billed quantities over compatible periods; explicit separation of expected variances / normal unused pool capacity from actionable exceptions; deep links to source evidence, client contracts, and affected draft invoices (including held derived charges); chronological issue history; and operator **Map**, **Retry**, **Acknowledge** (with required reason; preserves billing holds and never supplies cost), and **Resolve** (with required reason) actions.
- **Enterprise API Endpoints:**
  - `/api/integrations/marketplace/*` (`system_settings:read` for viewing/inspecting, `system_settings:update` for setup/enable/disable/retry; Enterprise Edition + Pro Integrations tier; rejects unauthenticated and client-portal users).
  - `/api/billing/marketplace/*` (`billing:read` or `invoice:read` for viewing/inspecting, `billing:update` or `invoice:update` for map/retry/acknowledge/resolve; Enterprise Edition + Pro Integrations tier; rejects unauthenticated and client-portal users).
- **Invoice PDF, Previews & Custom Templates (`packages/billing`, `ee/server`):**
  - `PDFGenerationService` and `renderTemplateOnServer` read saved invoice evidence snapshots for optional `licenseBreakdown` bindings or the localized Licence Breakdown appendix.
- **Client Portal (`packages/client-portal`):**
  - `InvoiceDetailsDialog` and `getClientInvoiceLicenceBreakdown` show the customer-safe snapshot projection for the portal user's finalized invoices.
- **Workflow Designer & Events Catalog (`ee/packages/workflows`):**
  - Event trigger selector (`listEventCatalogOptionsV2Action`, `WorkflowDesigner`, `CreateWorkflowFromTicketDialog`, `/api/workflow/registry/events`)
  - Events Catalog listing & category filter (`listEventCatalogWithMetricsAction`, `listEventCatalogCategoriesV2Action`, `EventsCatalogV2`)
  - Schema registry listing & event trigger builder (`listSchemaRegistryRefsAction`, `buildTriggerForCatalogEvent`, `createWorkflowFromEventAction`)
  - Workflow Run Dialog event selector (`getEventCatalogEntries`, `getEventCatalogEntryById`, `getEventCatalogEntryByEventType`, `WorkflowRunDialog`)

**Behavior:**
- Default is off (`'marketplace-core': false` in `DEFAULT_BOOLEAN_FLAGS`).
- Bootstrapped server-side in `server/src/lib/feature-flags/rootFeatureFlagBootstrap.ts` via `evaluateFeatureFlag('marketplace-core', { tenantId })` so `FEATURE_FLAG_TENANTS__MARKETPLACE_CORE`, `DISABLE_FEATURE_FLAGS`, and PostHog tenant targeting take effect on first paint without rebuilding the client bundle, while still honoring `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=marketplace-core:true` in `useFeatureFlag` for local development and QA.
- **Edition gating:** Enterprise Edition (Pro) only. In Community Edition (CE) builds, all marketplace UI surfaces remain absent/inert by edition regardless of feature flag state, `@enterprise/components/...` resolves to inert CE stubs under `packages/ee/src/`, and EE API routes are unavailable (`edition_unavailable`).
- **When disabled (default, and while loading):**
  - Integration Settings omits the Marketplace category and falls back direct `?category=marketplace` links to the default category without mounting the panel or firing API calls.
  - Billing omits the Issue Queue tab and sidebar entry, and direct `?tab=marketplace-issues` links fall back to the default Billing tab without mounting any marketplace components or querying marketplace permissions/APIs.
  - Invoice PDF rendering (`PDFGenerationService`) and template previews (`renderTemplateOnServer`) do not query marketplace snapshots, do not populate `viewModel.licenseBreakdown`, and produce identical HTML/PDF output to prior releases.
  - Client Portal `InvoiceDetailsDialog` renders no licence breakdown section and fires zero snapshot server actions (including while loading or on flag error); `getClientInvoiceLicenceBreakdown` returns `null` immediately on the server without querying snapshots.
  - Both `MARKETPLACE_ISSUE_OPENED` (`payload.MarketplaceIssueOpened.v1`) and `MARKETPLACE_RENEWAL_WINDOW_DUE` (`payload.MarketplaceRenewalWindowDue.v1`) are completely omitted from Workflow Designer trigger selectors, Events Catalog listings and categories, Schema Registry ref listings, and the Workflow Run Dialog event selector; attempting to build or attach a trigger from the catalog for either event rejects it as unknown. Existing workflows and all non-marketplace catalog events behave identically to prior releases.
- **When enabled (Enterprise Edition):**
  - Authorized operators see the Marketplace category in Integration Settings (`system_settings:read` / `system_settings:update`) and the Issue Queue tab/sidebar entry in Billing (`billing:read` / `invoice:read` to view; `billing:update` / `invoice:update` to mutate). Read-only users can view and inspect evidence/issues while mutation controls remain disabled and rejected server-side with HTTP `403`.
  - Both workflow triggers appear in Workflow Designer, Events Catalog, and the Workflow Run Dialog with their full typed payload fields available for conditions and action input mappings:
    - `MARKETPLACE_ISSUE_OPENED`: `issueCode`, `severity`, `scope`, `transitionKind`, `providerKey`, `clientId`, `bindingId`, `blocksBilling`, `recordReference`, etc.
    - `MARKETPLACE_RENEWAL_WINDOW_DUE`: `deadlineBasis` (`cancellation_deadline` vs `renewal_date_fallback`), `effectiveDeadlineAt`, `effectiveDeadlineLocalDate`, `cancellationDeadlineAt`, `renewalAt`, `leadWindowDays`, `businessTimezone`, `scheduledFor`, `windowDate`, `isCatchUp`, `providerKey`, `externalSubscriptionId`, `clientId`, `attributionScope`, `termFingerprint`, `recordReference`, etc.
  - Invoice PDFs and previews read strictly from the saved S12 invoice evidence snapshot (`readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge`) — never live assignments or costs — populating `WasmInvoiceViewModel.licenseBreakdown` for custom templates that bind it, or appending a localized, print-ready **Licence Breakdown** appendix when the resolved template does not bind `licenseBreakdown` directly and `includeLicenceBreakdownAppendix !== false`. Unbound/legacy invoices (no snapshot or zero segments) emit nothing.
  - Client Portal `InvoiceDetailsDialog` loads and renders the customer-safe **Licence Breakdown** section (product, SKU, distinct description, service dates, quantity/unit, proration ratio, sell unit price, and sell total in the snapshot's currency) strictly for the portal user's own finalized invoices. Wholesale costs, margins, supplier offers, pricing policies, version tokens, internal UUIDs, and pool residuals are structurally excluded from both PDF and portal payloads.
- **Backend durability:** Additive EE schema (`marketplace_workflow_occurrences`, `marketplace_renewal_window_rules`, `marketplace_invoice_evidence_snapshots`, `marketplace_invoice_evidence_snapshot_segments`), transactional issue-opening occurrence persistence, scheduled renewal-window evaluation/invalidation (`marketplace-renewal-window-scan` EE-only maintenance fan-out), S12 invoice evidence snapshot capture/finalization, and the retry-safe post-commit delivery service remain structurally available regardless of flag state, and only activate when explicitly configured marketplace bindings or renewal-window rules exist.

### 17. `marketplace-subscriptions`
Controls access to the Enterprise Marketplace and Subscription Core billing-admin UI surfaces (off by default).

**Affected Areas:**
- **Product Detail / Edit (`ProductsManager` / `QuickAddProduct`):**
  - Linked supplier offers, dated wholesale costs, source-of-authority policy selection (`provider_api`, `csv_import`, `statement`, `manual`), attributed dated manual cost entry, active product pricing policy assignment, and catalogue price publication preview/apply.
- **Billing Settings:**
  - Reusable MSP pricing policy management (`markup`, `target_margin`, `fixed_rate`, `catalog_price`, append-only versions, archiving).
  - Price Books tab & extended CSV/XLSX import (`PriceBookImportDialog`, `/api/migrations/price-books*`, `priceBookImportActions`) with explicitly labelled wholesale buy cost, suggested retail (MSRP reference-only), and MSP sell price destinations, plus competing cost source-of-authority resolution.
- **Client Detail (`ClientDetails`):**
  - Client-scoped attributed subscriptions and shared-pool allocations view (including held-conflict notices without exposing other clients' shares or attributing pool residual).
- **Contract Detail / Contract Lines (`ContractDetail` / `ContractLines`):**
  - Client-contract-scoped quantity authority binding (`cost_only`, `contracted`, `procured`, `assigned`), independent pricing policy controls (inherit product policy, contract-item policy override, or fixed-rate agreement), and first-eligible-period billing impact preview & idempotent apply.

**Behavior:**
- **When disabled (default):** Existing product catalog, Price Book CSV import, Client Detail, and Contract Detail/Lines screens render and behave identically to before without marketplace panels, tabs, or extra spreadsheet columns.
- **When enabled (Pro/Enterprise edition only):** Billing admins gain access to the marketplace configuration, extended spreadsheet import, client allocations, and contract-item preview/apply surfaces subject to RBAC and client-scope permissions. Community Edition builds keep all marketplace surfaces inert regardless of flag state.
- **Testing & Rollout:** Enable per tenant via `FEATURE_FLAG_TENANTS__MARKETPLACE_SUBSCRIPTIONS=<tenant-uuid>` (server-bootstrapped on first paint) or locally in development via `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=marketplace-subscriptions:true` / `DISABLE_FEATURE_FLAGS=true`.

### 18. `tax-provider-engine`
Rollout flag for tax providers: handing invoice tax to an outside service such as Avalara. Off by
default and tenant-targeted (PostHog, or `FEATURE_FLAG_TENANTS__TAX_PROVIDER_ENGINE`). It covers the
whole path and should stay off for a tenant until calculation, finalize, void and credit handling
have all shipped. Avalara itself is Enterprise Edition only.

**Affected Areas:**
- **Resolver:** `resolveEffectiveTaxProvider` answers "no provider" while off.
- **Settings server actions** (`packages/billing/src/actions/taxProviderActions.ts`): credentials,
  connection test, tenant default provider and tax code, client override, service tax code, tax code
  search and address check.
- **REST:** `/api/v1/financial/tax/provider-settings`, `/api/v1/financial/tax/avalara/*`,
  `/api/v1/clients/{id}/tax-provider*`, `/api/v1/clients/{id}/locations/{locationId}/address-check`
  and `/api/v1/services/{id}/provider-tax-code`.

**Behavior:**
- **Off (default):** the actions refuse and the routes answer 404, before any secret read, database
  write or call to a provider. Existing endpoints are unchanged; in particular, updating a service
  ignores `provider_tax_code`. Stored settings and credentials are kept.
- **On:** the operations above work for users with `billing` read or update, or `service` read or
  update for a service's code. Address checks also need `client` read. Client portal users are refused.

## Capabilities

`@alga-psa/core/capability` is a registry of capability gates. `co-managed`,
`co-managed-seat` and `ticket-conversations` each have their own resolvers and their own
`FORCE_CAPABILITIES` key. The keys are listed once in `CAPABILITY_KEYS`; the bootstrap, the probe
route and the middleware exemption all derive from it, so adding a capability is one key plus one
row in the seed table. `co-managed` and `co-managed-seat` shipped with 2.0 and carry no release
flag. A gate may declare one (`featureFlag` in its seed row, or `registerCapabilityGate`) while a
capability is rolling out, and then `admits` is flag AND eligibility; `ticket-conversations` does,
on `ticket-conversations`.

| Capability | Admits | Serves |
| --- | --- | --- |
| `co-managed` | an entitlement row | a relationship row (either side), an entitlement row, or a `co_managed` tenant |
| `co-managed-seat` | a `psa` tenant with an operational pool entitlement row, or an eligible hosted Seat-trial sponsor | any seat arrangement row |
| `ticket-conversations` | every tenant (a constant `true` seeded in core, no SQL), so the `ticket-conversations` flag alone admits it | a tenant with at least one `conversations` row (registered by `@alga-psa/conversations/server`) |

**Seat surfaces on the hot path.** With no release flag to answer first, the seat surfaces ask
`serves('co-managed-seat')` only where the authorization facts loaded with the reader say a seat
subject exists: the technician's list views need their own live scope, and the MSP list's
responsibility column and handoff need the tenant to hold a seat subject at all (the native
tenant probe loads those facts only then). A PSA tenant with no seat technician therefore still
reads no co-managed table on the ticket list and ticket screen paths.

**Purchase surface.** A purchase is how the first entitlement row comes to exist, so the
purchase/offer surface cannot be gated by `admits`. It is open for every tenant that reaches it
(hosted Pro, `account_management` read+update) whenever a co-managed offer is configured, and is
closed only by an unconfigured offer or `FORCE_CAPABILITIES=co-managed:off`. Unsetting the offer
(`STRIPE_CO_MANAGED_USER_PRICE_ID` / the catalog publication) is what keeps the entry point dark.

`co-managed-seat` eligibility has a second path for the hosted 15-day Seat trial (EE). A
`psa` tenant with no operational entitlement row is eligible when it appears in the
`co_managed_trial_sponsors` view (hosted Pro plan, not suspended, not manually billed, an
active or trialing base Stripe subscription whose access end is still in the future, and no
non-hosted entitlement) **and** the co-managed purchase surface is open. The purchase-surface
check requires a configured offer and reads the `co-managed` key, not `co-managed-seat`:
`FORCE_CAPABILITIES=co-managed:off` therefore also closes trial eligibility, while
`co-managed-seat:off` closes the seat shape as usual. The gate only decides whether a trial
may start; whether a trial-funded technician is served is decided at Seat admission from the
trial deadline and the base-subscription access end.

- `admits(capability, tenantId)`: may start new state. Forced value, else eligibility (AND the
  gate's release flag while it declares one). Eligibility defaults to false until a resolver is
  registered (or the key's seed supplies one).
- `serves(capability, tenantId)` / `filterServed`: keep serving existing state (workers,
  reads, inbound). Forced value, else participation. Never evaluates a flag.
- Every branch fails closed; errors never escape the gate. Decisions are cached for
  `CAPABILITY_CACHE_TTL_MS` (default 30000).
- Adapters: server action (`CapabilityUnavailableError`), REST (the standard 404
  `NotFoundError` body), RSC (`notFound()`), job (`job_skipped_capability_closed`), subscriber
  (fall-through), Temporal (`CapabilitySkip`). Next-bound adapters are in
  `@alga-psa/core/capability/server`; workers import only `@alga-psa/core/capability`.
- Browser: `useCapability('<key>')` (e.g. `'co-managed'`, `'ticket-conversations'`) reads the server bootstrap and never evaluates
  anything itself.
- `registerCapabilityGate` merges into the existing definition; resolvers registered
  separately survive a re-declaration. Remove one explicitly with
  `registerCapabilityEligibility(key, null)` / `registerCapabilityParticipation(key, null)`.

**Server-bootstrapped values.** The root layout passes `capability:<key>` (served),
`capability:<key>:admit` (admitted), and evaluated rollout flags such as `asset-checkout` to
`PostHogProvider initialFeatureFlags`. `useCapability` reads only the capability keys. `useFeatureFlag`
treats a bootstrapped flag as decided: it does not re-evaluate it in posthog-js, which
identifies the person (`anonymous_<tenant>_<user>`, no group) and could answer a group, person
or percentage rule differently. A gate that declares a flag again should therefore be targeted
by the `tenant` group or the `tenant` person property; both are what the server sends. Flags
that are not bootstrapped still follow PostHog updates.

Cost per server process: the bootstrap makes no PostHog call and no query at all, and the
capability decision itself makes none either until resolvers are registered. A flag evaluated
elsewhere costs one PostHog evaluation per tenant per 60 s (flag cache) and one `tenants` read
per tenant per 5 min (`TENANT_FLAG_PROPERTIES_TTL_MS`, the person properties every server flag
evaluation sends).

**Probe:** `GET /api/v1/capabilities/<key>` for each key in `CAPABILITY_KEYS` (authenticated MSP session; each probe path is exempted from the middleware API-key check by exact match, generated from `CAPABILITY_KEYS` in `exactApiKeySkipPaths`, because the route authenticates the session itself; other paths under `/api/v1/capabilities/` still need an API key) returns the
caller's own tenant decision and reasons with `Cache-Control: no-store`, or the standard 404
while the gate is closed. An unknown key gets the same 404, so the probe cannot be used to list
capabilities. It accepts no parameters. With the flag on, `/api/v1/capabilities/ticket-conversations`
answers `admitted: true, served: false` (`reasons.served: not-participating`) until the tenant has a
conversation.

**Kill switch `FORCE_CAPABILITIES`** (server env): comma-separated `key:on|off`, e.g.
`co-managed:off` or `ticket-conversations:off`. A malformed value on a known key forces that capability off. It overrides the
resolvers (and any declared flag) for that capability only, and no feature flag is affected:
`ticket-conversations:off` closes ticket conversations everywhere without touching `co-managed`,
`co-managed-seat` or any other tenant's flag.
Keys are matched whole: `co-managed-seat:off` closes the seat shape for every tenant
and leaves `co-managed` as it was, and `co-managed:off` does not close `co-managed-seat`. `NEXT_PUBLIC_FORCE_CAPABILITIES` is a dev/CI fallback for the browser only when
the bootstrap key is absent, and is ignored in production builds.

## Implementation Details

### User Identification
Users are identified in PostHog with tenant information via `PostHogUserIdentifier` component:
```typescript
posthog.identify(anonymousId, {
  tenant: user.tenant,
  user_type: user.user_type
});
```

### Key Components

1. **FeaturePlaceholder** (`/src/components/FeaturePlaceholder.tsx`)
   - Displays the "Under Construction" image
   - Responsive sizing with max height of 90vh

2. **SidebarWithFeatureFlags** (`/src/components/layout/SidebarWithFeatureFlags.tsx`)
   - Wraps the main sidebar to handle feature flags
   - Adds `underConstruction` property to disabled menu items

3. **FeatureFlagWrapper** (`/src/components/FeatureFlagWrapper.tsx`)
   - Generic wrapper component for feature flag conditional rendering

4. **FeatureFlagPageWrapper** (`/src/components/FeatureFlagPageWrapper.tsx`)
   - Page-level wrapper for showing placeholder on entire pages

## PostHog Configuration

To configure these feature flags in PostHog:

1. **Create Feature Flag:**
   - Key: `billing-enabled`, `advanced-features-enabled`, `email-configuration`, or `ai-assistant-activation`
   - Type: Boolean

2. **Set Rollout Conditions:**
   - Add condition: User property `tenant` equals `[your-tenant-id]`
   - Set to 100% for matching users
   - Default to 0% for all others

3. **Test:**
   - Enable for specific tenant
   - Verify placeholder appears for other tenants

## Usage Examples

### Checking Feature Flag in Component:
```typescript
const featureFlag = useFeatureFlag('billing-enabled');
const isEnabled = typeof featureFlag === 'boolean' ? featureFlag : featureFlag?.enabled;
```

### Conditional Rendering:
```typescript
{isEnabled ? (
  <ActualContent />
) : (
  <FeaturePlaceholder />
)}
```

### Hiding Content Completely:
```typescript
{isAdvancedFeaturesEnabled && (
  <WorkflowTasksSection />
)}
```

## Notes

- Feature flags are checked on the client side
- The construction image is located at `/images/under-construction.png`
- All text is included in the image itself (no additional text rendering)
- Service Types and Service Catalog remain accessible regardless of billing feature flag
