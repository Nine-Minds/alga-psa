# Scratchpad — Xero invoice draft sync and delegated tax

- Plan slug: `2026-12-05-xero-invoice-tax-sync`
- Created: 2026-12-05

## Decisions

- Treat the three reported symptoms as one invoice lifecycle: provider-aware UI, automatic tax-pending draft export, and subsequent tax reconciliation.
- Require wire-level Xero emulator reproduction before implementation. Extend the emulator to model tax calculation and changed-invoice polling rather than assuming its current invoice echo represents Xero behavior.
- Preserve intentional non-taxable treatment; a null internal tax rate alone does not establish that intent when Xero is the tax authority.

## Discoveries / constraints

- The translation key `invoicePreview.actions.syncNow` is hardcoded to QuickBooks, overriding the component's provider-specific default value. Drift action keys are also provider-specific in English.
- Scheduled accounting sync runs every 15 minutes and respects `autoSyncEnabled`. Its export drain only processes queued operations. Invoice auto-export is currently queued after finalization, while a `pending_external` invoice cannot be finalized until external tax import succeeds.
- Xero export resolves line `TaxType` from line resolution, a tax-region mapping, or service metadata. Without any `TaxType`, `defaultLineAmountType` selects `NoTax`. A charge with no tax region does not consult the configured region mapping.
- Manual invoice creation currently interprets a linked service with null `tax_rate_id` as non-taxable. This can suppress Xero auto tax despite a client tax region and a matching Xero tax mapping.
- Tax import runs directly after delegated export. Later inbound Xero invoice changes are classified as drift by total/document number, with no tax-refresh path.
- Read-only production investigation found the reported shape: auto-sync enabled; scheduled cycles succeeded; recent invoices remained drafts and received operations only after manual sync; mapped services had null internal tax-rate IDs; imported Xero tax was zero with line tax code `NONE`; a later tax-only Xero total change appeared as drift while Alga tax remained zero. No tenant or customer identifiers are recorded here.
- `packages/emulators/xero/src/core.ts` copies invoice payload fields without calculating tax. `wire.ts` provides invoice upsert and single-invoice read but not changed-invoice list polling. Its catalog has `OUTPUT` and `NONE` only. Extend it with the relevant automatic tax type and polling semantics.

## Reproduction and verification

1. Seed a Xero emulator organisation, contact, item, and auto-tax type; wire a test Alga tenant to the emulator.
2. Configure the tenant for external tax and automatic sync, with a mapped client region and a service lacking an internal numeric rate. Generate a draft and advance the scheduled sync. Before the fix, no export operation is queued.
3. Manually export that draft before the fix. Capture `LineAmountTypes`, `TaxType`, and returned tax. The current path should reproduce `NoTax`/zero; verify external tax import records zero.
4. Change only tax in the emulator, then run overlapping scheduled polls. Before the fix, the invoice should become drift while Alga tax remains unchanged.
5. After the fix, repeat the same wire-level sequence and assert automatic export, calculated/imported tax, idempotent tax-only refresh, and material-drift guards.

## Key code

- `packages/billing/src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx`
- `server/public/locales/*/msp/invoicing.json`
- `packages/billing/src/services/accountingSync/syncProducers.ts`
- `server/src/lib/jobs/handlers/accountingSyncCycleHandler.ts`
- `packages/billing/src/actions/taxSourceActions.ts`
- `packages/billing/src/services/invoiceService.ts`
- `packages/billing/src/adapters/accounting/xeroAdapter.ts`
- `packages/billing/src/services/accountingExportService.ts`
- `packages/billing/src/services/accountingSync/driftDetector.ts`
- `packages/emulators/xero/src/{core,wire,register}.ts`

## Open questions

- Choose the persisted representation for an intentional non-taxable line versus an unconfigured tax-delegated line.
- Choose the draft-ready event and the scheduled reconciliation boundary so partially edited drafts are never exported.
- Define the safe state and accounting adjustment for later Xero tax corrections on finalized or paid invoices.
