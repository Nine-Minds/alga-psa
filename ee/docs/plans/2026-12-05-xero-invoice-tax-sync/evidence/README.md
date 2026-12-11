# Evidence — Xero invoice draft sync and delegated tax

All checks were run without starting the web app server (`:3000`), as required.

## Wire-level journey through the real client and scheduled cycle

`xero-delegated-tax-journey.txt` runs
`server/src/test/integration/accounting/xeroDelegatedTaxSync.integration.test.ts`
(17 passing). It starts the real Xero emulator on an ephemeral HTTP port, points
the real `XeroClientService` at it (`XERO_API_BASE_URL`, token/connections URL
overrides), and drives `runAccountingSyncCycle` with the real `XeroAdapter`
against a disposable PostgreSQL database (`xero_tax_gate_<pid>` on
`127.0.0.1:5432`, not the app `server` DB). It proves:

- **Auto-export (T002/T003):** a ready `draft + pending_external` invoice is
  enqueued once by scheduled reconciliation (a second overlapping pass adds no
  op), exported by the cycle, mapped in Xero, and imported with nonzero tax —
  with the outbound request inspected to show `LineAmountTypes=Exclusive`,
  `TaxType=OUTPUT`, and no `TaxAmount` sent. Auto-sync off enqueues nothing.
- **Zero-tax / mapping (T004):** an explicit non-taxable line exports as
  `NoTax`/`NONE`, imports zero, and moves to `external`; an intended-taxable
  line whose region has no tax mapping is never sent to Xero, has no mapping,
  and records no successful import.
- **Generated-line intent (T004b):** `persistInvoiceCharges` (the non-manual
  path) persists `tax_treatment='taxable'`, `is_taxable=true`, and the client
  region for a delegated null-rate service, so the unresolved mapping then
  fails at export instead of silently sending NoTax.
- **Later tax drift (T005):** changing only Xero tax out of band to 5% imports
  exactly once across two overlapping cycles (Alga tax 250, total 5250) and
  refreshes the mapping baseline (`sync_token` matches the edited
  `UpdatedDateUTC`).
- **Material drift (T006):** changing a Xero line net amount files drift and
  leaves Alga totals intact.
- **Re-export identity (T008):** re-enqueuing the mapped invoice updates the
  same Xero draft (`InvoiceID`, `LineItemID` preserved, no duplicate).

Because the suite owns a disposable DB, it never touches the application
`server` database. `.env.localtest` points at a stale host/port; the suite
overrides `DB_HOST=127.0.0.1`, `DB_PORT=5432`, `TEST_DB_PORT=5432`, and
`TEST_DB_NAME=xero_tax_gate_<pid>` before the test DB config module loads.

## Emulator protocol tests (behavioral, independent)

`xero-emulator-test.txt` — `npm --prefix packages/emulators/xero test`
(33 passing). Asserts tax arithmetic for `Exclusive`/`Inclusive`/`NoTax`,
`UpdatedDateUTC` advancement, `If-Modified-Since` + 100-record paging,
out-of-band tax/material edits, and outbound request inspection.

## Application unit/integration tests

`accounting-unit-tests.txt` — `syncProducers.test.ts`, `driftDetector.test.ts`,
`xeroAdapter.spec.ts` (66 passing), including the shared auto-export
eligibility rule (draft+`pending_external`, auto-sync off, cutoff, prepayment,
blocked status).

## Partial-draft protection

Scheduled reconciliation only considers an unmapped `draft + pending_external`
invoice when it has at least one non-discount charge with a nonzero net amount
**and** its `updated_at` is older than a 5-minute quiet period
(`DRAFT_EXPORT_QUIET_PERIOD_MS`). A multi-save edit in progress therefore waits
for the next cycle instead of being exported half-finished. Event-time enqueue
(create/finalize/tax-source switch) remains immediate because it runs after the
committing transaction.

## Before/after reproduction (acceptance criterion 6)

- `symptoms-before.txt` — the three `SYMPTOM-*` journeys from
  `xeroDelegatedTaxSync.integration.test.ts` run against the **pre-fix
  application code** (`05be66cea5`, in a scratch checkout, with this branch's
  Xero emulator and the journey test file overlaid; the emulator is needed
  because the base emulator copied tax fields instead of calculating tax). All
  three FAIL, over the emulator's HTTP surface and the real client/adapter/cycle:
  1. no export is queued or sent by a scheduled cycle for a ready tax-pending draft;
  2. a manual export is sent with `LineAmountTypes=NoTax` and zero tax is imported;
  3. a tax-only Xero edit becomes `drift` and Alga tax stays unchanged.
- `symptoms-after.txt` — the same three tests on this branch: PASS.

## Added in the audit pass

- `t001-ui-test.txt` — `InvoicePreviewPanel.providerCopy.render.test.tsx`
  renders the real `InvoicePreviewPanel` with the shipped English and Spanish
  locale files and asserts the Sync / Re-export / Accept buttons, drift
  feedback and refusal feedback name Xero or QuickBooks and never the other;
  the Sync click passes the provider's adapter type. (The older
  `...providerCopy.i18n.test.ts` is only a source/JSON consistency check.)
- Guards (T002): cutoff, blocked (`cancelled`/`paid`), missing connection, and
  the 5-minute quiet period, in addition to auto-sync off.
- Material drift (T006): net amount, document number, added line, removed line;
  each files drift and leaves Alga subtotal/tax/total and the charge set intact.
- Refresh refusal (T005b): credit applied, payment recorded.
- Remediation (F020): `REMEDIATION.md`'s per-invoice repair against the emulator.
- `typecheck.txt` — `tsc --noEmit` for `packages/billing` and `packages/emulators/xero`.

## Added during human-review preparation

- **Drift re-export keeps Xero's confirmed tax (T008b).** The live walkthrough
  found that resolving drift with *Re-export to Xero* after a tax-only refresh
  re-resolved the line's `TaxType` from the region mapping (`OUTPUT`) while
  sending Alga's imported `TaxAmount` (5%). Xero recalculated 8.25%, so Xero
  held $108.25 while Alga held $105.00 and the mapping read `synced`; later
  cycles never noticed because the new baseline matched Xero. The adapter now
  re-exports an already-imported line with its Xero-confirmed
  `external_tax_code`. `t008b-before-fix.txt` shows the new test failing with
  the fix stashed; `xero-delegated-tax-journey.txt` shows all 18 passing.

## Round 8 (Xero-only delegated tax, tax-only refresh by delivery state)

All runs on this VM without the app server. Database suites use a disposable
database on `127.0.0.1:5432` (`TEST_DB_NAME=xero_tax_gate_<pid>` /
`hotpath_<pid>` / `test_acct_db_<pid>`).

| File | What it shows |
| --- | --- |
| `round8-before-fix.txt` | The new tests run with the round-8 source changes stashed (tests kept) on base `735860762b`: journey 13 failed / 2 passed (T053 and T070 are by-design regression guards), `syncProducers.test.ts` 5 failed, UI/unit 17 failed. Sample: T072's sent invoice was rewritten 5413 → 5250 by the old automatic refresh; T050's QuickBooks draft got an export op; T052's QuickBooks null-rate line was stored taxable. |
| `round8-xero-journey.txt` | Full journey after: **49 passed**, including T050–T055 (QuickBooks/no-connection negatives) and T070–T076 (refresh policy, Accept Xero tax). |
| `round8-accounting-unit-tests.txt` | Accounting units: 467 passed (non-DB) + 42 passed (`*.db.test.ts` on 5432). |
| `round8-ui-tests.txt` | Billing UI/unit: **119 passed** (LineItem, ManualInvoices, InvoicePreviewPanel incl. the Accept Xero tax action, InvoiceHistorySection tax record, sync badge/header, deriveTaxTreatment). |
| `round8-hotpath-budget.txt` | Hot-path budget: 6 passed; `invoice.generate` stays at 232 statements. |
| `round8-checks.txt` | Xero emulator tests 34 passed; `tsc --noEmit` clean for `packages/billing`, `packages/emulators/xero`, `packages/db`; migration lint 0 violations. Server `tsc` not run (OOM on this VM). |
| `round8-syncProducers-vs-main.diff` | `syncProducers.ts` against `origin/main`. The finalize trigger (default) runs main's checks in main's order: auto-sync, prepayment skip, cutoff by invoice date, connected integration, enqueue. No status or adapter check. Only `trigger: 'tax_pending'` and the scheduled reconciliation consult `adapterAutoExportsTaxPendingDrafts`. T051 pins this through the DB. |
