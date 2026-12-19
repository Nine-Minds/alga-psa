# REST Manual Invoice Billing-Profile Due Date Plan

Source card: `c4810a2f-4157-42c8-bcdb-b9becfb69604` ("REST manual invoices ignore billing-profile payment terms").
Baseline: branch `codex/seattle-c4810a2f-4157-42c8-bcdb-b9becfb69604` at `44c5ffe7be` (includes merged PR #3811, `ac34289403`).

## Executive finding: core defect is already fixed on this branch

The described `computeDueDate` implementation is no longer present. The branch already contains the shared billing-profile resolution on the REST manual-invoice path, introduced on `main` by:

- `e568dc3173` — "fix(billing): resolve payment terms/method/billing profile for quote-converted and REST manual invoices (alga-2026-0002724)" (deletes `computeDueDate` / `getPaymentTermDays`, switches REST manual creation to `resolveInvoiceBillingTerms`, adds `billingProfileId` to `manualInvoiceRequestSchema`, validates profile ownership/active state, records `billing_profile_id` and `payment_method` on the row).
- `0fbca769b8` — resolves REST manual-invoice currency through the shared helper and fixes related draft profile terms.
- `46e16d6ed5` — uses `invoiceTermSnapshot` on the manual insert and preserves explicit `dueDate`/`paymentTermId`.

Current code (`server/src/lib/api/services/InvoiceService.ts:2602`):
- `generateManualInvoice` validates `data.billingProfileId` with `assertBillingProfileBelongsToClient` (belongs to client and `is_active !== false`), calls `resolveInvoiceBillingTerms(trx, tenant, data.clientId, currentDate, data.billingProfileId, data.paymentTermId)`, inserts `...invoiceTermSnapshot(billingTerms, data.dueDate)`, `payment_method: billingTerms.paymentMethod`, `billing_profile_id: billingTerms.billingProfileId`, and attributes charges through `persistManualInvoiceCharges`.
- `server/src/lib/api/schemas/invoiceSchemas.ts:457` already exposes optional `billingProfileId`, `paymentTermId`, and `dueDate`; `server/src/lib/api/openapi/routes/financialInvoices.ts:361` already documents `InvoiceManualBody` with the same fields, and generated OpenAPI/MCP artifacts match.
- `server/src/test/integration/api/invoiceService.manualInvoiceTerms.integration.test.ts` already covers the three required scenarios (default-profile override, client terms with default profile, explicit owned profile, foreign-client 400) plus currency and update guards.

Therefore this plan is primarily a verification/hardening plan. It records the decisions explicitly and scopes only the remaining gap (manual-invoice POST response bill-to identity parity and two missing regression cases). No new migration is needed.

## Scope decisions

### Decision 1 — Delete `computeDueDate`; use the shared resolver

Adopted and already implemented. `computeDueDate` and `getPaymentTermDays` are absent from `InvoiceService.ts`. The REST manual path uses `resolveInvoiceBillingTerms` from `@alga-psa/billing/lib/billing/invoiceDueDate` (re-exporting `shared/billingClients/invoiceBillingTerms.ts`), which calls `resolveEffectiveBillingIdentity` (profile field-by-field, then client, then tenant default, then system Net 30) and `dueDateForPaymentTerms`. An omitted profile inherits the client's default profile through `ensureClientDefaultBillingProfile`, matching the UI path in `packages/billing/src/actions/manualInvoiceActions.ts`. Do not reintroduce any local due-date arithmetic or `clients.payment_terms` query in `InvoiceService`.

### Decision 2 — Accept optional `billingProfileId`; record profile on the row and charges

Adopted and already implemented:

- **Request field:** keep the existing camelCase `billingProfileId` on `manualInvoiceRequestSchema` and `InvoiceManualBody` (do not add a second snake_case alias on this endpoint). It is optional; `null`/omitted means the client's default profile. Validation is `assertBillingProfileBelongsToClient` (`InvoiceService.ts:394`): the profile must exist in the tenant, have `client_id === data.clientId`, and not have `is_active === false`. Failure throws `ValidationError` → HTTP 400 with `code: 'VALIDATION_ERROR'` and `details.code: 'BILLING_PROFILE_NOT_FOUND'`, `details.billingProfileId`; the transaction rolls back so no invoice or charges are created. This is intentionally identical to the UI action's `BILLING_PROFILE_NOT_FOUND` behavior.
- **Invoice row:** record `billing_profile_id = billingTerms.billingProfileId` (always the resolved profile, including the client default when the caller omits it), plus `payment_method`, payment-term snapshot fields, and explicit `dueDate` override via `invoiceTermSnapshot`. `billingTerms.billingProfileId` is non-null by contract.
- **Charges:** `persistManualInvoiceCharges` receives `billing_profile_id: data.billingProfileId ?? undefined`, so an explicit request profile makes charges `billing_profile_source = 'explicit'`; an omitted profile becomes `client_default` via the shared charge attribution path. This mirrors UI manual invoices.
- **Other identity fields:**
  - `payment_method`: already resolved profile-first by `resolveInvoiceBillingTerms` and persisted.
  - `currency_code`: `client_billing_profiles` has no currency column, so profiles cannot override currency. `resolveManualInvoiceCurrency` correctly resolves request → client `default_currency_code` → tenant `default_billing_settings.default_currency_code`; keep as is.
  - billing contact/email: not stored on the invoice row; downstream send/email/render paths already accept the persisted `billing_profile_id` (`resolveInvoiceBillingRecipient`, `InvoiceModel.getFullInvoiceById`). No storage change needed.
  - bill-to name/address on the POST response: `generateManualInvoice` currently hand-builds the returned view model from raw `getClientDetails` (`client.name = client.client_name`, `client.address = client.location_address`, `contact = { name: '', address: '' }`), so a profile with `bill_to_name`/`bill_to_location_id` is not reflected in the immediate POST response even though the row stores the profile and the UI-created invoice response does reflect it. This is the one residual product change to make.
  - REST read-model projections (`getInvoiceClient` / list `include_client`) also read client billing location rather than profile bill-to; aligning them is a broader read-model change and is deliberately deferred (the stored invoice and UI renderer already resolve the profile).

### Decision 3 — Tests

Required cases already exist in `invoiceService.manualInvoiceTerms.integration.test.ts`; add the two targeted cases not yet present and one assertion for the response identity change.

## Exact changes per file

### 1. `server/src/lib/api/services/InvoiceService.ts`

- `generateManualInvoice(data, context)`:
  - Keep `resolveManualInvoiceCurrency`, `assertBillingProfileBelongsToClient`, `resolveInvoiceBillingTerms`, `invoiceTermSnapshot`, profile insert, and charge attribution exactly as now.
  - Replace the hand-built `createdInvoice` view-model assembly after `updateInvoiceTotalsAndRecordTransaction` (around lines 2695–2745, including the separate `updatedItems` query and manual `Temporal.PlainDate` due-date conversion) with:
    ```ts
    createdInvoice = await InvoiceModel.getFullInvoiceById(trx, tenant, invoiceId);
    ```
    This uses the same hydrator as UI-created invoices and returns profile-resolved `client.name`/`client.address` (via `billingProfile.bill_to_name`/`bill_to_location_id`), `billing_profile_id`, `billing_profile_name`, term snapshot (`readInvoiceSnapshot`), `payment_method`, `currencyCode`, and charges. Keep the existing `if (!invoiceRecord)` guard unnecessary once removed; keep the `if (!createdInvoice)` post-transaction guard. Keep `tenantDb` usage elsewhere in the method so `invoiceServiceManualInvoiceTenantScoped.contract.test.ts` remains satisfied.
  - Keep the catch mapping: `InvalidPaymentTermError` → `ValidationError` (400); `MissingManualInvoiceCurrencyError` → `ValidationError` (400); `Client not found` → `NotFoundError` (404); service/discount/quantity errors unchanged.
- Do not touch `getClientDetails`, `assertBillingProfileBelongsToClient`, `createDraft`, `update`, or `getInvoiceClient`.

### 2. `server/src/lib/api/schemas/invoiceSchemas.ts`

- No schema shape change required. Confirm `manualInvoiceRequestSchema` keeps `billingProfileId: uuidSchema.optional()` (line 459), `paymentTermId: paymentTermIdSchema.nullish()`, `dueDate: dueDateSchema.optional()`.

### 3. `server/src/lib/api/openapi/routes/financialInvoices.ts`

- No route/body change required if `InvoiceManualBody` already matches `manualInvoiceRequestSchema` (`billingProfileId`, `paymentTermId`, `dueDate`, `currency_code`). If the response hydrator change adds fields to the response, no registered response schema constrains `ApiSuccess` (generic success envelope), so generated artifacts should remain reproducible. Run the artifact reproducibility test to confirm rather than regenerating unless it diffs.

### 4. `packages/billing/src/actions/manualInvoiceActions.ts` and shared billing identity helpers

- No production change. UI manual creation already validates and passes `billingProfileId`, calls `resolveInvoiceBillingTerms`, and inserts `invoiceTermSnapshot`/`billing_profile_id`/`payment_method`.

### 5. `server/src/test/integration/api/invoiceService.manualInvoiceTerms.integration.test.ts`

Keep all existing cases; add:

1. **Card-example regression (Net 30 client, default profile Net 7, omitted profile):** set client `payment_terms: 'net_30'`, ensure default billing profile, set its `payment_terms: 'net_7'`; call `generateManualInvoice` with no `billingProfileId`; assert `header.billing_profile_id === defaultProfileId`, `daysBetween(invoice_date, due_date) === 7`, and `payment_term_source === 'profile'`.
2. **Client with no override keeps current due date:** existing "uses client terms and preferred method..." uses `net_15`; add/confirm a `net_30` default-profile-null case asserting 30 days and `billing_profile_id === defaultProfileId` so the unchanged-default behavior is explicitly pinned.
3. **Explicit inactive profile rejected on REST manual path:** create a client profile, set `is_active: false`, call `create({ billingProfileId: inactiveId })`; assert rejection `{ statusCode: 400, details: { code: 'BILLING_PROFILE_NOT_FOUND' } }` and no invoice row added (existing foreign-profile test already asserts row count).
4. **POST response bill-to identity:** give the selected profile `bill_to_name: 'Acme AP'` and a `bill_to_location_id` of a client location; create a manual invoice and assert `(created as any).client.name === 'Acme AP'`, `(created as any).client.address` matches the profile location, and `(created as any).billing_profile_id` equals the resolved profile.

### 6. Schema/API contract tests (optional but cheap)

- Add a focused case to `server/src/test/unit/api/invoicePaymentMethod.schema.test.ts` or a new `manualInvoiceRequestSchema` unit test asserting `billingProfileId` is optional, accepts a UUID, and rejects a non-UUID/malformed value with 400 validation. No need to duplicate existing terms tests in `server/src/test/unit/api/invoiceService.computeDueDate.test.ts` (which already asserts profile-aware resolution).

## API contract summary

- `POST /api/v1/invoices/manual` accepts optional `billingProfileId` (UUID), `paymentTermId`, `dueDate` (YYYY-MM-DD), `currency_code` in addition to `clientId`/`items`/`expirationDate`/`isPrepayment`.
- Omitted profile → client's default billing profile; explicit profile → that profile if it belongs to `clientId` and is active.
- Backward compatible response fields on success (`201`): view model hydrated by `getFullInvoiceById` (same shape as UI-created manual invoice; includes profile-resolved `client`, `billing_profile_id`, `billing_profile_name`, term snapshot, `currencyCode`, `invoice_charges`).
- Error contract:
  - Invalid/missing/foreign/inactive profile: `400 VALIDATION_ERROR` with `details.code = 'BILLING_PROFILE_NOT_FOUND'`, `details.billingProfileId`.
  - Invalid payment term selection: `400 VALIDATION_ERROR` (`InvalidPaymentTermError`).
  - Missing currency everywhere: `400 VALIDATION_ERROR` (`MissingManualInvoiceCurrencyError`).
  - Unknown client: `404 NOT_FOUND`.

## Backwards-compatibility risks

- Clients whose default billing profile overrides `payment_terms` already get the profile's due date on this branch (intended parity with UI; this is a behavior change versus pre-fix releases and must be called out in the card/PSA ticket resolution).
- Clients with a default profile that has NULL overrides keep the exact prior due date (profile fields inherit client field-by-field; free-text legacy terms fall through to Net 30 as before).
- Explicit `dueDate` from caller still wins and sets `due_date_overridden`; explicit `paymentTermId` overrides profile terms when active.
- Profile lookup/validation runs inside the same transaction as insert, so invalid profiles produce no partial invoice, charge, or totals rows.
- Switching the response hydration to `getFullInvoiceById` may add fields (e.g. `billing_profile_name`, `po_number`, recurring summaries) to the POST response and may perform a few extra tenant-scoped reads; confirm existing contract tests (`invoiceServiceManualInvoiceTenantScoped.contract.test.ts`, `invoiceResponseSchema.compatibility.test.ts`) and any snapshot expectations stay green.
- `getFullInvoiceById` expects tenant-scoped tables and parses minor units; it is already used by the UI manual path, so behaviour matches the UI. Verify it does not regress the REST `currencyCode` casing (existing integration asserts `currencyCode`).
- No change to `computeDueDate`-related unit test file semantics; it continues to test shared resolution.

## Verification

Run targeted tests only (not long suites):

- `npx vitest run server/src/test/integration/api/invoiceService.manualInvoiceTerms.integration.test.ts` (from `server` workspace/package per repo script conventions).
- `npx vitest run server/src/test/unit/api/invoiceServiceManualInvoiceTenantScoped.contract.test.ts server/src/test/unit/api/invoiceService.computeDueDate.test.ts server/src/test/unit/api/invoiceResponseSchema.compatibility.test.ts`.
- `npx vitest run server/src/test/unit/api/invoicePaymentMethod.schema.test.ts`.
- If OpenAPI is touched or the response shape affects artifact reproducibility: `npx vitest run server/src/test/unit/api/openApiArtifactReproducibility.test.ts` (do not run the full suite).
- Typecheck the touched packages if feasible.

## Deliberately not done

- No tenant-level default payment term or relative due-date presets (separate asks from `alga-2026-0002607`).
- No snake_case alias `billing_profile_id` on the manual-invoice request body; camelCase `billingProfileId` is the established REST contract (the DB column remains `billing_profile_id`).
- No per-item `billingProfileId` on `manualInvoiceItemSchema`; UI supports per-line overrides, REST manual items do not, and the card does not ask for it.
- No `currency_code` override on billing profiles (the table has no such column; client + tenant default remains canonical).
- No backfill of historical invoices or changes to recurring invoice generation/quote conversion (already using shared resolution).
- No broad alignment of REST invoice list/get `client` read-model projections (`getInvoiceClient` / `joinClientBillingAddress`) to profile bill-to identity; only the manual-create response is aligned because it is the endpoint in scope. If read-model parity is desired later, add a separate card.
- No change to UI paths (`manualInvoiceActions.ts`, `invoiceGeneration.ts`, `billingAndTax.ts`), which already use the shared identity resolution.
