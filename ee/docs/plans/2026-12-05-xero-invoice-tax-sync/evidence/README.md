# Evidence — Xero invoice draft sync and delegated tax

All checks were run without starting the web app server (`:3000`), as required.

## Emulator protocol tests (behavioral)

`xero-emulator-test.txt` — `npm --prefix packages/emulators/xero test`
(32 passing, 5 files). The new `tests/taxAndPolling.test.ts` drives the
emulator over its real HTTP surface and asserts:

- `LineAmountTypes=NoTax` / `TaxType=NONE` ⇒ line `TaxType=NONE`, zero tax,
  totals equal net.
- A configured `TaxType` (`OUTPUT`) calculates per-line and invoice totals
  (`SubTotal`, `TotalTax`, `Total`).
- An out-of-band `edit-invoice-tax` control action changes only tax and moves
  `UpdatedDateUTC` forward.
- `GET /api.xro/2.0/Invoices` honors `If-Modified-Since` and pages at 100.
- `state/received-requests` proves the outbound `LineAmountTypes` and `TaxType`
  Alga actually sent.
- An out-of-band material edit changes net amounts and the document number.

Before this change the emulator copied supplied tax fields without calculating
tax and had no changed-invoice list endpoint, so these behaviors could not be
exercised. The tests above are the behavioral model of Xero that the Alga path
now relies on.

## Application unit/integration tests

`accounting-unit-tests.txt` — `syncProducers.test.ts`, `driftDetector.test.ts`,
`xeroAdapter.spec.ts` (66 passing). Covers the shared auto-export eligibility
rule (draft+`pending_external`, auto-sync off, cutoff, prepayment, blocked
status), the drift guard, and the adapter payload behavior.

## What was not run here

The full DB-backed emulator journey (seed tenant → real `XeroClientService` →
scheduled `runAccountingSyncCycle` → immediate tax import) was not executed in
this session because it needs the tenant secret provider and DB test lane
wired to the emulator host. That remains the strongest next verification step;
see the plan's T002/T003/T005/T006/T008. The component/i18n test for provider
copy was run directly (`InvoicePreviewPanel.providerCopy.i18n.test.ts`).
