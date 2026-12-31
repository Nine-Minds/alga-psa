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

## Implementation decisions (draft implementation, rev 2)

- **Tax intent** is persisted in `invoice_charges.tax_treatment` (`taxable` | `non_taxable` | NULL=legacy), migration `20261205120000`. A null `tax_rate_id` never implies exemption; legacy rows (`NULL`) keep their old meaning via `is_taxable`.
- **Eligibility** is one shared rule (`isInvoiceEligibleForAutoExport` in `syncProducers`): auto-sync on, not prepayment, not cancelled/void/voided/paid, draft only when `tax_source = pending_external`, invoice date on/after the cutoff. Event-time enqueue also requires a connected provider/realm; scheduled reconciliation is scoped to the cycle's adapter and realm.
- **Quiet period (heuristic, 5 min).** Scheduled reconciliation only exports an unmapped delegated draft with a non-discount, non-zero charge whose `updated_at` is older than `DRAFT_EXPORT_QUIET_PERIOD_MS` (5 min). The number is a judgement call, not derived from data: it trades up to ~one extra 15-minute cycle of latency for not exporting a draft mid-edit. Event-time enqueue (create/finalize/switch to delegation) is immediate. Revisit if operators report either half-exported drafts or slow first export.
- **Open question 3 — paid/finalized invoices (decided).** A tax-only Xero edit is applied only for `tax_source = external`, status draft/finalized/sent/overdue/open, **no credit applied, no recorded payment, no export in flight**. Anything else is filed as drift with `tax_refresh_refused_reason` (`credit_applied`, `payments_recorded`, `export_in_progress`, `invoice_status_*`) and Alga amounts are untouched. Rationale: changing the total of an invoice with money already applied would invalidate balance/credit accounting, and this work does not own those adjustments. Tested (`T005b`).
- **Open question 4 — existing zero-tax exports (decided).** No script, no bulk action. Per-invoice, operator-consented repair using the existing tax-source action (draft only), proven by integration test `F020`. See `REMEDIATION.md`. Legacy mappings have no `line_baseline`, so they are never auto-refreshed; they drift, which is the safe default.
- **Evidence method.** `evidence/symptoms-before.txt` is the pre-fix failure of the `SYMPTOM-*` journeys run in a scratch checkout of `05be66cea5` (+ the Xero emulator and the journey test file); `symptoms-after.txt` is the same tests on this branch.
- **Emulator** `edit-invoice` control also supports `addLines` / `removeLineIndexes` so line add/remove drift can be exercised over the wire.
- **Invoice list column headers (resolved):** `InvoiceSyncColumnHeader` renders the provider-aware header for the `draftsTab` and `finalizedTab` sync columns, so they no longer read "QuickBooks" for other providers.

## Review preparation fixes (round 4)

Found while rehearsing the human review against the emulator; each has a test that fails without the fix.

- **Tax-exempt client, manual line.** `persistManualInvoiceCharges` taxed a no-rate service line for a tax-exempt client under delegation, unlike generated charges. It now stays `non_taxable` (test: "under delegated tax, a no-rate service line is taxable for an ordinary client but stays non_taxable for a tax-exempt client").
- **Line added in the draft editor.** Picking a service with no local rate seeded an explicit Non-taxable (`tax_rate_id: null`), so the added line was saved `non_taxable` and exported to Xero as `NONE` with zero tax. Under delegation the editor now seeds "no override" (`undefined`, shown as "Set by accounting system") and the server applies the delegation default (UI test: "a no-rate service added on a delegated (Xero) draft is saved with the matching tax intent").
- **Line edited in the draft editor.** `updateInvoiceManualItems` changed `is_taxable`/`tax_region` but not `tax_treatment`, which is what the export reads, so switching an existing line to Non-taxable (or to a rate) did not change what Xero received. An explicit choice now rewrites `tax_treatment` (DB test: "draft adjustments on a delegated invoice: ...").
- "Set by accounting system" appears only while a line has no override. Choosing Non-taxable or a rate replaces it; reselecting the service restores it.

## Repair round 7 (verification of the two review findings)

Both findings were already repaired in Round 6 (`2068486bbe`); this round verified them against the tree and filled the one missing behavioural coverage gap. No application behaviour changed.

- **Finding 1 — region fallback scoped to delegated invoices.** Confirmed present and base-preserving: `resolveGeneratedChargeTaxRegion` returns `chargeTaxRegion || client.tax_region` for internal-tax invoices and `chargeTaxRegion ?? client.region_code ?? client.tax_region ?? null` only when `tax_source IN ('pending_external','external')`; `persistFixedInvoiceCharges` non-delegated keeps `charge.ticket_fixed_fee_id ? charge.tax_region : client.tax_region` (plan: `planTaxRegion ?? client.tax_region ?? null`); the Xero adapter falls back to `clientRow.region_code` only when `xeroComputesTax`. `T011a`–`T011e`, `T011f` pass.
- **Gap filled — project-schedule persistence.** Round 6 only unit-tested the resolver (`T011f`), not the `persistProjectScheduleCharges` wiring. Added `T011g` (internal-tax project-schedule line stores `client.tax_region` = US-NY and computes 10%, not region_code US-CA) and `T011h` (delegated counterpart stores US-CA). `persistProjectScheduleCharges` is now exported for the behavioural test only.
- **Finding 2 — explicit Non-taxable collapsed label.** Confirmed present: `LineItem` shows `(Non-Taxable)` for `tax_rate_id === null` or `tax_treatment === 'non_taxable'`, and hides it for a provider-taxed no-rate line. `T012a`–`T012e` pass, including the rendered `ManualInvoices` editor for saved charges.
- **Verification:** full `xeroDelegatedTaxSync.integration.test.ts` 34/34; accounting unit suite 207/207; `LineItem`/`ManualInvoices`/resolver/provider-copy 40/40; `packages/billing` and `packages/emulators/xero` tsc 0; emulator tests 34/34; migration lint 55/55; hot-path budget 6/6 (disposable DB on 5432). `server` `tsc --noEmit` OOMs (exit 134) on this VM — environmental.
