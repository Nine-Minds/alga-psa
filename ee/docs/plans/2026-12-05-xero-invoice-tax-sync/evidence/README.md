# Evidence — Xero invoice draft sync and delegated tax

All checks were run without starting the web app server (`:3000`), as required.

## Wire-level journey through the real client and scheduled cycle

`xero-delegated-tax-journey.txt` runs
`server/src/test/integration/accounting/xeroDelegatedTaxSync.integration.test.ts`
(7 passing). It starts the real Xero emulator on an ephemeral HTTP port, points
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
(32 passing). Asserts tax arithmetic for `Exclusive`/`Inclusive`/`NoTax`,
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
