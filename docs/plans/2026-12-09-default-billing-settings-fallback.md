# Fallback to In-Memory Defaults When `default_billing_settings` Row Is Absent

## Problem

Invoice generation fails with `Error: No billing settings found` for tenants that never ran the onboarding billing step (`setupBilling`) or saved a setting in `Settings > General > Billing > General`, because neither tenant provisioning nor client creation inserts a `default_billing_settings` or `client_billing_settings` row.

- `packages/billing/src/actions/invoiceGeneration.ts` (`generateInvoiceForLockedSelectionInputs`, lines ~3764–3773) loads `client_billing_settings` and `default_billing_settings` and throws `new Error('No billing settings found')` when both are absent, even though `settings` is only consulted on zero-dollar invoices for `suppress_zero_dollar_invoices` and `zero_dollar_invoice_handling`.
- Meanwhile, `packages/billing/src/actions/billingSettingsActions.ts` (`getDefaultBillingSettings`) returns in-memory defaults (`zeroDollarInvoiceHandling: 'normal'`, `suppressZeroDollarInvoices: false`, `enableCreditExpiration: true`, `creditExpirationDays: 365`, `creditExpirationNotificationDays: [30, 7, 1]`, `defaultCurrencyCode: 'USD'`) when no row exists, so the UI looks already configured.
- Reported on Discord by ZeroMHz (2026-11-02) and previously in PSA ticket `alga-2026-0002642` (2026-10-05, Justin Williams / LUITPro).

## Design & Non-Goal

- **Follow the codebase's optional-row contract** (already used by `getDefaultBillingSettings`, `readTenantDefaultPaymentTerms`, `resolveCreditDrawdownPolicy`, `ensureClientBillingSettingsRow`, and currency/renewal readers): fall back in code to the canonical defaults rather than throwing.
- **Do NOT seed `default_billing_settings` with `default_currency_code = 'USD'` during tenant provisioning.** `default_billing_settings.default_currency_code` is `NOT NULL DEFAULT 'USD'`, and AMP imports (`server/src/lib/migrations/MigrationPlanner.ts` and `server/src/lib/migrations/appliers/entityAppliers.ts` via `resolveConfiguredTenantCurrency` in `packages/inventory/src/lib/tenantCurrency.ts`) intentionally rely on an absent row to detect an unconfigured tenant currency (`CONFIG_TENANT_CURRENCY_MISSING`) instead of silently importing non-USD prices as USD. Seeding during EE provisioning would also leave existing cloud tenants and self-hosted CE installs unfixed.

## Implementation Plan

1. **Shared default billing settings constants (CE-safe)**
   - Define a single shared set of fallback values matching `getDefaultBillingSettings` (e.g., in `shared/billingClients/billingSettings.ts` or a small constants helper imported by `packages/billing`, `shared/billingClients`, and `packages/jobs`):
     - `zeroDollarInvoiceHandling = 'normal'`
     - `suppressZeroDollarInvoices = false`
     - `enableCreditExpiration = true`
     - `creditExpirationDays = 365`
     - `creditExpirationNotificationDays = [30, 7, 1]`
2. **Fix `generateInvoiceForLockedSelectionInputs` (`packages/billing/src/actions/invoiceGeneration.ts`)**
   - Replace the `if (!settings) throw new Error('No billing settings found')` guard with per-field fallback:
     - `suppressZeroDollarInvoices = clientSettings?.suppress_zero_dollar_invoices ?? defaultSettings?.suppress_zero_dollar_invoices ?? DEFAULT_SUPPRESS_ZERO_DOLLAR_INVOICES`
     - `zeroDollarInvoiceHandling = clientSettings?.zero_dollar_invoice_handling ?? defaultSettings?.zero_dollar_invoice_handling ?? DEFAULT_ZERO_DOLLAR_INVOICE_HANDLING`
   - Keep `client_billing_settings` overriding `default_billing_settings`, overriding the in-memory default.
   - Clean up dead `'No billing settings found'` error-mapping branches in `server/src/lib/api/services/InvoiceService.ts` and `packages/billing/src/actions/invoiceGenerationActionErrors.ts` only if nothing else in the repo throws that string.
3. **Align silent-divergence readers so behavior matches `getDefaultBillingSettings` when no row exists**
   - `packages/billing/src/lib/creditExpirationDate.ts`: fall back `expirationDays` to `365` when `enableCreditExpiration` is true and neither client nor tenant settings specifies `credit_expiration_days` (preserving explicit `null`/disabled behavior when configured).
   - `packages/billing/src/actions/invoiceModification.ts` (project deposit credits around lines 507–523): fall back `expirationDays` to `365` consistently with `resolveCreditExpirationDate`.
   - `packages/billing/src/actions/creditExpirationSettingsActions.ts`: fall back `credit_expiration_days` to `365` and `credit_expiration_notification_days` to `[30, 7, 1]` when neither client nor tenant row exists.
   - `packages/jobs/src/lib/handlers/expiringCreditsNotificationHandler.ts` and `packages/jobs/src/lib/handlers/expiringHourBlocksNotificationHandler.ts`: when `default_billing_settings` has no row, fall back to `[30, 7, 1]` instead of skipping; when a row exists with an explicitly empty array `[]`, still skip notifications.
4. **Preserve AMP currency guard**
   - Do not modify `resolveConfiguredTenantCurrency`, `MigrationPlanner.ts`, or `entityAppliers.ts`.

## Verification

- **Invoice generation without settings rows:** Integration/unit test confirming `generateInvoiceForLockedSelectionInputs` succeeds when both `client_billing_settings` and `default_billing_settings` are empty — for (a) a positive-amount invoice, (b) a zero-dollar invoice (created as `'normal'`, not suppressed), and (c) with `default_billing_settings` and `client_billing_settings` overrides taking precedence in order.
- **Credit expiration & notifications without settings rows:** Unit tests confirming `resolveCreditExpirationDate`, project deposit credit issuance, `getCreditExpirationSettings`, and both expiring-notification handlers apply the `365` / `[30, 7, 1]` defaults when no row exists, while respecting explicit `enable_credit_expiration = false` or `credit_expiration_notification_days = []`.
- **AMP currency guard intact:** Confirm `resolveConfiguredTenantCurrency` still returns `null` when `default_billing_settings` has no row.
- **CE & EE checks:** Run relevant unit/integration tests and typechecks; confirm no EE-only imports are introduced into CE packages.
