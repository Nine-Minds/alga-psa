# Draft Billing-Profile Terms, Adjustment Line Refresh, and REST Manual Invoice Currency Plan

Source card: `0f0a379c-b62e-446e-b010-225561d21b54` (follow-up to PR #3832 / ticket `alga-2026-0002724`).
Codebase baseline: branch `codex/seattle-0f0a379c-b62e-446e-b010-225561d21b54` at commit `a33823b5c9c5ce93cfafb096a480fa73b0d2a789`.

## Problem

Three defects cause draft invoice terms, line-item profile displays, and REST manual invoice currency to diverge from the client's billing profile and currency configuration:

1. **UI Invoice Details profile changes keep stale terms (`packages/billing/src/actions/invoiceModification.ts:911-1090`, `packages/billing/src/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard.tsx:184-193`)**:
   - `updateDraftInvoiceProperties` validates and saves `billing_profile_id` (`:981-1001`, `:1047-1068`) and calls `repointHeaderFollowingCharges` (`:1053-1058`) without `source`, but never calls `resolveInvoiceBillingTerms` (`packages/billing/src/lib/billing/invoiceDueDate.ts:34-47`). It leaves the old `due_date` and `payment_method` intact, and when clearing `billingProfileId` to `null` it writes `null` rather than resolving back to the client's default profile as REST `InvoiceService.update` (`server/src/lib/api/services/InvoiceService.ts:974-1034`) does.
   - `DraftInvoiceDetailsCard.tsx:187` also unconditionally submits `dueDate: formState.dueDate || null` (carrying the pre-edit due date), which would look like an explicit caller override if not omitted when untouched during a profile change.
2. **Invoice adjustments / lines show stale line profiles after a header profile save (`packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx:494-613`, `DraftInvoiceAdjustmentsCard.tsx:53-110`, `ManualInvoices.tsx:508-655`)**:
   - `DraftInvoiceDetailsCard.tsx:224` invokes `onSaved?.(updated)` -> `InvoicePreviewPanel.tsx:494-512` (`handleDraftInvoiceUpdated`), which increments `previewRefreshCounter` (`:510`) and invokes `onDraftInvoiceUpdated?.(updated)` (`:511`).
   - `InvoicePreviewPanel.tsx:595-612` does not pass `refreshKey={previewRefreshCounter}` to `DraftInvoiceAdjustmentsCard`, and `ManualInvoices.tsx:655` keys its `fetchItems` effect only on `[invoice?.invoice_id, readRetry]`. Even after `repointHeaderFollowingCharges` moves header-following lines in the database, the adjustment editor keeps the old `billing_profile_id` values until a full page reload.
3. **REST manual invoices default to `USD` (`server/src/lib/api/services/InvoiceService.ts:2512-2650`, `server/src/lib/api/schemas/invoiceSchemas.ts:441-447`)**:
   - `InvoiceService.generateManualInvoice` inserts into `invoices` (`:2541-2557`) without `currency_code`, letting PostgreSQL's column default `'USD'` apply, and maps `currencyCode: invoiceRecord.currency_code || 'USD'` at `:2634`.
   - `manualInvoiceRequestSchema` (`server/src/lib/api/schemas/invoiceSchemas.ts:441-447`) and `InvoiceManualBody` (`server/src/lib/api/openapi/routes/financialInvoices.ts:354-362`) do not expose an optional `currency_code`, and `generateManualInvoice` does not resolve currency from the client (`clients.default_currency_code`) or tenant settings (`default_billing_settings.default_currency_code`).

## Decisions

1. **Single shared draft profile-change helper (`applyDraftBillingProfileChange`)**:
   - Create `packages/billing/src/lib/billing/applyDraftBillingProfileChange.ts` exporting `applyDraftBillingProfileChange(trx, params)`. Both `packages/billing/src/actions/invoiceModification.ts` (relative import) and `server/src/lib/api/services/InvoiceService.ts` (`@alga-psa/billing/lib/billing/applyDraftBillingProfileChange` via `tsconfig.base.json:67` / `server/tsconfig.json:162`) can import it directly.
   - Rules inside `applyDraftBillingProfileChange`:
     - Only act when the draft's `billing_profile_id` changes (`requestedBillingProfileId !== undefined && requestedBillingProfileId !== (previousBillingProfileId ?? null)`).
     - Call `resolveInvoiceBillingTerms(trx, tenant, clientId, invoiceDate, requestedBillingProfileId)` (`packages/billing/src/lib/billing/invoiceDueDate.ts:34`).
     - Resolve `billingProfileId = terms.billingProfileId` (so passing `null` resolves to the client default profile with `repointSource = 'client_default'`, and passing an explicit profile ID sets `repointSource = 'explicit'`).
     - Return `dueDate: explicitDueDateProvided ? undefined : terms.dueDate` and `paymentMethod: explicitPaymentMethodProvided ? undefined : terms.paymentMethod` so explicit caller-supplied values in the same request are never overwritten.
     - Unless `repointCharges === false` (used by `InvoiceService.update` when `data.items` replaces all items), call `repointHeaderFollowingCharges(trx, { tenant, invoiceId, fromProfileId: previousBillingProfileId, toProfileId: terms.billingProfileId, source: repointSource })` (`packages/billing/src/lib/billing/repointHeaderFollowingCharges.ts:30`).
2. **UI save semantics for `dueDate` and `paymentMethod`**:
   - Make `dueDate?: string | null` optional on `DraftInvoicePropertiesUpdateInput` (`packages/billing/src/actions/invoiceModification.ts:692-703`), add optional `paymentMethod?: PreferredPaymentMethod | null`, and return `paymentMethod?: PreferredPaymentMethod | null` on `DraftInvoicePropertiesUpdateResult` (`:705-712`).
   - In `DraftInvoiceDetailsCard.tsx:184-193`, when `formState.billingProfileId !== savedState.billingProfileId` and `formState.dueDate === savedState.dueDate`, omit `dueDate` (leave it `undefined`) so `updateDraftInvoiceProperties` re-resolves `due_date` from the new profile's terms; when `formState.dueDate !== savedState.dueDate` (operator explicitly edited or cleared `dueDate`) or when the profile did not change, send `dueDate: formState.dueDate || null`.
3. **In-place line-profile refresh via `refreshKey` propagation**:
   - Pass `refreshKey={previewRefreshCounter}` from `InvoicePreviewPanel.tsx:595` into `DraftInvoiceAdjustmentsCard`, forward `refreshKey` from `DraftInvoiceAdjustmentsCard.tsx:181-188` into `<ManualInvoices />`, and add `refreshKey` to the `fetchItems` effect dependency list in `ManualInvoices.tsx:655`.
   - Keeping `DraftInvoiceAdjustmentsCard`'s client/services/capability load effect keyed on `[invoice.invoice_id, loadAttempt]` avoids flashing a card-level spinner while still causing `ManualInvoices` to re-run `getInvoiceAdjustmentSnapshot(invoiceIdToFetch)` (`ManualInvoices.tsx:537`) with `preserveDraft = false`, updating `currentInvoiceData` and `items` (where `LineItem.tsx:161-186` already includes `billing_profile_id` in `itemSyncKey` and syncs automatically).
4. **Shared manual invoice currency resolution with no hardcoded currency fallback**:
   - Create `packages/billing/src/lib/billing/resolveManualInvoiceCurrency.ts` exporting `resolveManualInvoiceCurrency(trx, tenant, clientDefaultCurrency, requestedCurrencyCode)`.
   - Resolution order: normalized `requestedCurrencyCode` -> normalized `clientDefaultCurrency` -> normalized `default_billing_settings.default_currency_code` (read via `tenantDb(trx, tenant).table('default_billing_settings').select('default_currency_code').first()`).
   - Never fall back to a hardcoded `'USD'`: if all three sources are null/empty, throw a `ValidationError` (in REST via `ApiError` or explicit error mapped by `manualInvoiceActions`). Both `InvoiceService.generateManualInvoice` (`server/src/lib/api/services/InvoiceService.ts:2512`) and `packages/billing/src/actions/manualInvoiceActions.ts:179-185` will call this helper.
   - Accept optional `currency_code` (3-character trimmed uppercase ISO code, matching `server/src/lib/api/schemas/client.ts:91`) on `manualInvoiceRequestSchema` and `InvoiceManualBody`, and regenerate OpenAPI/MCP artifacts with `npm run generate:artifacts`.

## Changes per defect

### Order of work
1. Implement shared helpers (`applyDraftBillingProfileChange`, `resolveManualInvoiceCurrency`) and wire Defect 1 (`invoiceModification.ts`, `InvoiceService.ts`, `DraftInvoiceDetailsCard.tsx`).
2. Wire Defect 2 (`InvoicePreviewPanel.tsx`, `DraftInvoiceAdjustmentsCard.tsx`, `ManualInvoices.tsx`).
3. Wire Defect 3 (`invoiceSchemas.ts`, `financialInvoices.ts`, `InvoiceService.ts`, `manualInvoiceActions.ts`) and run `npm run generate:artifacts`.
4. Add/update unit, component, and integration tests across all three defects.

### Defect 1 — Draft billing-profile change re-resolves terms and re-points charges
1. `packages/billing/src/lib/billing/applyDraftBillingProfileChange.ts` (new):
   - Export `applyDraftBillingProfileChange(trx, params)` and its input/result interfaces, calling `resolveInvoiceBillingTerms` (`packages/billing/src/lib/billing/invoiceDueDate.ts:34`) and `repointHeaderFollowingCharges` (`packages/billing/src/lib/billing/repointHeaderFollowingCharges.ts:30`).
2. `packages/billing/src/actions/invoiceModification.ts`:
   - `DraftInvoicePropertiesUpdateInput` (`:692-703`): make `dueDate?: string | null` optional; add optional `paymentMethod?: PreferredPaymentMethod | null`.
   - `DraftInvoicePropertiesUpdateResult` (`:705-712`): add `paymentMethod?: PreferredPaymentMethod | null`.
   - `updateDraftInvoiceProperties` (`:911-1090`):
     - Keep all validation guards (`hasPermission`, `assertInvoiceNotExported` `:970`, draft status `:976`, profile ownership/active `:987-1001`, duplicate invoice number `:1003-1014`) before any database write.
     - Replace the separate inline `repointHeaderFollowingCharges` + second `invoices.update` (`:1047-1068`) with a call to `applyDraftBillingProfileChange` when `movesProfile` is true (`explicitDueDateProvided: input.dueDate !== undefined`, `explicitPaymentMethodProvided: input.paymentMethod !== undefined`), and fold resolved `billing_profile_id`, `due_date`, and `payment_method` into the `invoices` update (or apply them once all guards have passed).
     - Resolve `resolvedBillingProfileName` (`:1070-1075`) against the final `resolvedBillingProfileId` (including when `billingProfileId: null` resolved to the client default profile) and return `dueDate`, `paymentMethod`, `billingProfileId`, and `billingProfileName`.
3. `server/src/lib/api/services/InvoiceService.ts`:
   - `InvoiceService.update` (`:843-1100`): replace lines `:974-1034` (`profileChangedOnDraft` + `resolveInvoiceBillingTerms` + `repointHeaderFollowingCharges`) with a call to `applyDraftBillingProfileChange(trx, ...)` passing `explicitDueDateProvided: data.due_date !== undefined`, `explicitPaymentMethodProvided: data.payment_method !== undefined`, and `repointCharges: !data.items`, applying the returned `billingProfileId`, `dueDate`, and `paymentMethod` onto `updateData`. Keep the existing `invoice_payments` guard (`:921-931`) and `assertBillingProfileBelongsToClient` (`:913-920`) before the write.
4. `packages/billing/src/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard.tsx`:
   - `handleSave` (`:184-193`): when `invoice.client_has_multiple_billing_profiles` and `formState.billingProfileId !== savedState.billingProfileId` and `formState.dueDate === savedState.dueDate`, omit `dueDate` from the `updateDraftInvoiceProperties` payload so the server re-resolves `due_date` from the new profile; otherwise send `dueDate: formState.dueDate || null`.
   - `nextSavedState` (`:213-221`): already assigns `dueDate: updated.dueDate ?? ''` and `billingProfileId: updated.billingProfileId ?? null`, so the card immediately displays the re-resolved due date on save.

### Defect 2 — Invoice adjustments card refreshes line profiles after header save
1. `packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx`:
   - Line `:595`: pass `refreshKey={previewRefreshCounter}` to `<DraftInvoiceAdjustmentsCard />` (which already bumps at `:510` inside `handleDraftInvoiceUpdated` when `DraftInvoiceDetailsCard` calls `onSaved(updated)` at `:224`).
   - Also verify `handleDraftInvoiceUpdated` (`:494-512`) and `InvoicePreviewPanel` preview reload (`:290-366`) continue updating `draftInvoiceEditorSummary` and `detailedInvoiceData`.
2. `packages/billing/src/components/billing-dashboard/invoicing/DraftInvoiceAdjustmentsCard.tsx`:
   - `DraftInvoiceAdjustmentsCardProps` (`:22-27`): add `refreshKey?: number`.
   - Render (`:181-188`): forward `refreshKey={refreshKey}` to `<ManualInvoices />`.
3. `packages/billing/src/components/billing-dashboard/ManualInvoices.tsx`:
   - `ManualInvoicesProps` (`:78-98`) & `ManualInvoicesContent` (`:290-299`): add `refreshKey?: number`.
   - `fetchItems` effect (`:508-655`): include `refreshKey` in the dependency array at `:655` (keeping `preserveDraft` tied strictly to `readRetry !== initialInvoiceReadRetryRef.current`, so an external `refreshKey` bump applies the fresh `getInvoiceAdjustmentSnapshot` result at `:537-622` and updates `items[i].billing_profile_id` at `:600`).
   - `LineItem.tsx:148-186` already watches `item.billing_profile_id` in `itemSyncKey` and syncs its profile selector without changes.

### Defect 3 — REST manual invoices resolve currency via shared helper
1. `packages/billing/src/lib/billing/resolveManualInvoiceCurrency.ts` (new):
   - Export `resolveManualInvoiceCurrency(trx, tenant, clientDefaultCurrency, requestedCurrencyCode)`: trims/uppercases `requestedCurrencyCode`, then `clientDefaultCurrency`, then `default_billing_settings.default_currency_code` via `tenantDb(trx, tenant).table('default_billing_settings').select('default_currency_code').first()`. Throws an explicit error if none yields a non-empty currency code (no `'USD'` fallback).
2. `packages/billing/src/actions/manualInvoiceActions.ts`:
   - `generateManualInvoice` (`:179-185`): replace inline resolution + `|| 'USD'` with `await resolveManualInvoiceCurrency(knex, tenant, client.default_currency_code, request.currency_code)`.
3. `server/src/lib/api/schemas/invoiceSchemas.ts` & `server/src/lib/api/openapi/routes/financialInvoices.ts`:
   - `manualInvoiceRequestSchema` (`server/src/lib/api/schemas/invoiceSchemas.ts:441-447`): add `currency_code: z.string().trim().min(3).max(3).transform((value) => value.toUpperCase()).optional()`.
   - `InvoiceManualBody` (`server/src/lib/api/openapi/routes/financialInvoices.ts:354-362`): add `currency_code: zOpenApi.string().min(3).max(3).optional()`.
   - Run `npm run generate:artifacts` to update `sdk/docs/openapi/alga-openapi*.{json,yaml}`, `server/src/lib/mcp/registry.generated.ts`, and `ee/server/src/chat/registry/apiRegistry.generated.ts`.
4. `server/src/lib/api/services/InvoiceService.ts`:
   - `generateManualInvoice` (`:2512-2650`): call `await resolveManualInvoiceCurrency(trx, tenant, client.default_currency_code, data.currency_code)` after `getClientDetails` (`:2526`), pass `currency_code: currencyCode` into `tenantDb(trx, tenant).table('invoices').insert(...)` (`:2541-2557`), and set `currencyCode: invoiceRecord.currency_code` at `:2634` without `|| 'USD'`. Keep `tenantDb(` structural scoping intact for `invoiceServiceManualInvoiceTenantScoped.contract.test.ts`.

## Tests

1. **Unit — shared helpers & UI action re-resolve**:
   - New `packages/billing/src/lib/billing/__tests__/applyDraftBillingProfileChange.test.ts` and `packages/billing/src/lib/billing/__tests__/resolveManualInvoiceCurrency.test.ts` covering: explicit profile move, clearing profile back to client default (`source: 'client_default'`), preserving explicit `dueDate` / `paymentMethod`, currency precedence (`request` > `client` > `default_billing_settings`), and error when no currency is configured.
   - Update `packages/billing/tests/invoiceModification.updateDraftInvoiceProperties.test.ts` (`:241-314` and add new cases): mock/exercise `resolveInvoiceBillingTerms` + `repointHeaderFollowingCharges` to verify that changing `billingProfileId` when `dueDate` is `undefined` updates `due_date`, `payment_method`, `billing_profile_id`, and `invoice_charges`; explicit `dueDate` / `paymentMethod` in the same call are preserved; clearing `billingProfileId: null` resolves to the client default profile; duplicate-number failure leaves nothing modified.
   - Update `packages/billing/src/components/billing-dashboard/invoicing/DraftInvoiceDetailsCard.billingProfile.test.tsx`: verify that changing only the billing profile omits `dueDate` from `updateDraftInvoiceProperties` and updates the displayed due date from the returned `updated.dueDate`, while an operator-edited due date is sent explicitly.
   - Update `server/src/test/unit/billing/manualInvoiceActions.billingProfile.test.ts`: ensure `resolveManualInvoiceCurrency` path is covered for request, client, and settings fallback.
2. **Component — adjustment lines refresh on header profile save**:
   - Update `packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.test.tsx`: verify that when `DraftInvoiceDetailsCard` fires `onSaved(updated)`, `DraftInvoiceAdjustmentsCard` receives an incremented `refreshKey`.
   - Update `packages/billing/src/components/billing-dashboard/ManualInvoices.expandedSave.test.tsx` (or add a dedicated test alongside it): verify that incrementing `refreshKey` on `ManualInvoices` (`variant="draftAdjustments"`) re-fetches `getInvoiceAdjustmentSnapshot` and updates the rendered line's `billing_profile_id` without unmounting or reloading the page.
3. **Integration & Contract — REST manual invoice currency & OpenAPI reproducibility**:
   - Extend `server/src/test/integration/api/invoiceService.manualInvoiceTerms.integration.test.ts`:
     - Client with `default_currency_code: 'AUD'` creates a REST manual invoice (`generateManualInvoice`) with `currency_code === 'AUD'` on both the `invoices` row and returned view model.
     - Client with `null` `default_currency_code` falls back to `default_billing_settings.default_currency_code` (e.g. `'EUR'`).
     - Explicit `currency_code` in `ManualInvoiceRequest` overrides client and billing settings.
     - Existing `InvoiceService.update` `D2` tests (`:327-480`) continue to pass through the shared `applyDraftBillingProfileChange` helper.
   - Run `server/src/test/unit/api/invoiceServiceManualInvoiceTenantScoped.contract.test.ts` and `server/src/test/unit/api/openApiArtifactReproducibility.test.ts` to confirm tenant-scoping and generated artifact parity.

## Out of scope

- Adding a `payment_method` editor field to `DraftInvoiceDetailsCard.tsx` (the card shows invoice number, dates, client, amount, and billing profile; re-resolved `payment_method` is persisted on the invoice row and visible in the rendered invoice preview/API).
- Backfilling `currency_code` on already-created historical REST manual invoices (such as `INV-000141`).
- Changing `InvoiceService.create` (`POST /api/v1/invoices`, `server/src/lib/api/services/InvoiceService.ts:760-788`) or recurring invoice generation currency logic, which are separate endpoints/paths.
- Adding the `invoice_payments`-recorded block to `updateDraftInvoiceProperties` (tracked separately if UI payment-lock parity is needed; `InvoiceService.update:921-931` keeps its payment guard).

## Risks

1. **Test mock drift on `resolveInvoiceBillingTerms` / `default_billing_settings`**: existing unit tests that mock Knex (`packages/billing/tests/invoiceModification.updateDraftInvoiceProperties.test.ts`, `server/src/test/unit/billing/manualInvoiceActions.*.test.ts`) stub specific table queries (`invoices`, `client_billing_profiles`). Calling `resolveInvoiceBillingTerms` or `resolveManualInvoiceCurrency` inside those actions will read `clients` / `default_billing_settings`, so unit test stubs must handle those queries or mock the shared helpers cleanly.
2. **Discarding in-progress line edits on `ManualInvoices` refresh**: re-running `fetchItems` on `refreshKey` replaces `items` from `getInvoiceAdjustmentSnapshot`. In the normal flow (clicking Save in `DraftInvoiceDetailsCard`), the adjustments card has no unsaved edits, or any in-flight line edits would otherwise conflict with re-pointed `billing_profile_id` rows; only `readRetry` uses `preserveDraft` for auth recovery.
3. **Strict no-hardcoded-currency behavior**: removing `'USD'` fallback in `resolveManualInvoiceCurrency` means any test or broken tenant row without `client.default_currency_code` and without `default_billing_settings.default_currency_code` will fail loudly instead of silently writing `'USD'`. All production tenants have `default_billing_settings.default_currency_code` (`NOT NULL DEFAULT 'USD'`), and integration tests already call `ensureDefaultBillingSettings`.
4. **OpenAPI / MCP artifact drift**: updating `InvoiceManualBody` in `server/src/lib/api/openapi/routes/financialInvoices.ts` will fail `openApiArtifactReproducibility.test.ts` unless `npm run generate:artifacts` is run and the generated files are committed in the same PR.
