# PRD: Resolve empty recurring invoice windows

- Slug: `empty-recurring-window-resolution`
- Date: `2026-12-12`
- Status: Draft

## Summary

A recurring invoice window that has ended but holds nothing billable (for example, a monthly
Time & Materials period with no approved time dated inside it) has no way to leave the
Automatic Invoices list. It shows as "Ready", Preview fails with a misleading "billed in arrears,
wait for the service period to end" message, and Generate either issues a $0 invoice or, when
zero-dollar invoices are suppressed, does nothing and leaves the window "Ready" indefinitely.

This plan makes the engine say *why* a window is empty, shows that on the list before the user
clicks anything, and gives billing staff a Skip action that retires the window without an invoice,
while keeping any time logged against it later billable.

## Problem

Observed shape: a client on an hourly (T&M) contract line, monthly arrears cadence, with no time
entries dated in one month. The month's window is listed as Ready with amount "Calculated at
generation".

1. **Misleading error.** `BillingEngine` returns zero charges. Generation throws the bare string
   `'Nothing to bill'` (`packages/billing/src/actions/invoiceGeneration.ts`, preview and generate
   paths). `EXPLAINED_PREVIEW_FAILURES` in `invoiceGenerationActionErrors.ts` maps every
   `'Nothing to bill'` to `NOTHING_TO_BILL`, whose copy says arrears lines can only be invoiced
   after the service period ends. For a window that ended weeks ago, the copy is wrong and sends
   the user looking for a timing problem that does not exist. The mapping matches the English
   sentence (already marked `LEVERAGE: friction engine-failure-identity`).
2. **No exit.** `recurring_service_periods` already models a `skipped` lifecycle state, a
   `skip` provenance reason ("Skipped by billing staff"), and a domain operation
   (`shared/billingClients/skipOrDeferRecurringServicePeriod.ts`) permitted on
   `generated`/`edited`/`skipped` rows. `skipped` is already excluded from due selection
   (`DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES`). But no server action persists a
   skip and no screen offers it. The Service Periods table lists "skip" under Allowed Actions as
   text only.
3. **Silent no-op on Generate.** With `suppress_zero_dollar_invoices` on and no persistable
   content, generation returns `null` and the period stays unbilled, so the row returns as Ready
   on every visit. With suppression off, the only way to clear the row is to issue a $0 invoice
   the customer does not need.
4. **The list cannot tell.** The list shows "Ready" and "Calculated at generation" for usage and
   hourly windows because it never asks whether anything billable falls in the window.

## Goals

- The engine reports an empty window with a typed reason, not an English sentence, and each
  reason has accurate copy (no billable activity, usage not recorded, not yet due, and so on).
- The Automatic Invoices list shows an ended window with no billable activity as
  "No billable activity" instead of "Ready", before the user previews or generates.
- Billing staff can Skip such a window from the list row and from the empty-window error. Skip
  persists a `skipped` revision of the service period. The window leaves the list and no invoice
  is created.
- A skipped window can be restored to due (un-skip) from the Service Periods view.
- Approved time dated inside a skipped window is still billed: it rides the contract line's next
  invoice the same way late time inside an invoice-claimed window does.
- Generate with zero-dollar suppression never silently no-ops: it reports the window as empty
  and offers Skip.

## Non-goals

- Bulk-skip across many clients (a multi-select Skip on the list may fall out naturally, but is
  not required).
- Auto-skipping empty windows without a human action.
- Defer (moving a period's invoice window) UI, even though the domain op exists.
- Changing how cadence windows are materialized or how arrears/advance timing is computed.
- Changing $0-invoice policy settings themselves.

## Users and Primary Flows

Persona: MSP billing admin or manager running month-end from Billing > Automatic Invoices.

1. **Empty window, seen up front.** The list row for the ended month reads "No billable activity",
   with the amount column saying "Nothing to bill" instead of "Calculated at generation". The row
   offers **Skip period**. Confirming records the skip and the row disappears.
2. **Empty window, found on preview/generate.** The user selects the row and clicks Preview or
   Generate. The error says no approved billable time or usage falls in the window
   (with the window dates) and offers **Skip period** inline.
3. **Time arrives later.** A technician logs and approves time dated inside the skipped month.
   The next invoice for that contract line includes it, marked as late for the skipped window,
   and the time is flagged invoiced exactly once.
4. **Skipped by mistake.** In Billing > Service Periods the skipped row shows state "Skipped".
   **Restore** returns it to due, and it reappears on Automatic Invoices.

## UX / UI Notes

- Status chip: a neutral "No billable activity" variant beside the existing Ready / Not yet due
  chips. Detail line: "No approved time or usage is dated in this period."
- Amount column: "Nothing to bill" in place of "Calculated at generation" for these rows.
- Skip confirmation dialog: names the client, contract line and period; states that no invoice is
  created and that time logged into this period later will bill on the next invoice. Uses the
  standard dialog component; no raw IDs.
- Rows with no billable activity stay unchecked by Select All and do not count toward
  "Generate Invoices (n)".
- Error panel for `NO_BILLABLE_ACTIVITY` includes the Skip button (same action as the row).
- Service Periods view: Allowed Actions renders Skip/Restore as real buttons where the mutation
  permission allows them.
- All new copy goes through `msp/invoicing` locale keys.

## Requirements

### Functional Requirements

**Typed empty-window reasons (engine layer)**
- The billing engine's result carries a typed refusal/emptiness reason instead of callers
  inferring it from `charges.length === 0` plus a string. At minimum:
  `NO_BILLABLE_ACTIVITY` (no approved, uninvoiced, billable time/usage in or carried into the
  window), plus the existing `RECURRING_PERIODS_NOT_MATERIALIZED`, `NO_ACTIVE_CONTRACT_LINES`,
  and usage states, which keep their current codes.
- Generation and preview map the typed reason to an action error by code.
  `EXPLAINED_PREVIEW_FAILURES` string matching is removed for these cases.
- The `NOTHING_TO_BILL` arrears copy is replaced. A window that has not ended is already gated
  as "Not yet due" before generation. The empty-window copy states the actual reason and dates.

**Billable-activity probe (shared by list and engine)**
- One query module answers, for a batch of (contract line, service window) pairs, whether any
  approved, uninvoiced, billable time or usage falls inside the window or is carried into it.
  It uses the same predicates the engine's hourly/usage loaders use, not a second copy that can
  drift. The engine's loaders and the list both call it.
- `getAvailableRecurringDueWork` uses the probe for hourly and usage-only windows on the current
  page and marks them `noBillableActivity`. Fixed, bucket and product lines are unaffected:
  they always have content.

**Skip / restore persistence**
- New server action `skipRecurringServicePeriod(recordId, note?)`: loads the live record, applies
  `skipOrDeferRecurringServicePeriod({ operation: 'skip' })`, and persists the superseded and
  edited revisions in one transaction via the existing supersede write path used by
  regeneration and repair. Refuses locked/billed rows with the domain's reason.
- New server action `restoreRecurringServicePeriod(recordId)`: turns a skipped row back into a
  due row (new revision, state `edited`, provenance recorded).
- Both require `billing.recurring_service_periods:manage_future`.
- Skip is refused if the window has billable activity at the time of the skip. Re-check inside
  the transaction with the probe, so time approved between listing and clicking is not orphaned.

**Late time across skipped windows**
- `loadInvoiceClaimedWindows` / `loadCarriedForwardWindows` (`lateHourlyTime.ts`) treat a live
  `skipped` period as a claimed, closed window, so approved time dated inside it rides the
  line's next invoice with the late marker and the same 90-day lookback.
- Late-time notices and the late-hourly-time listing (`getLateApprovedHourlyTime`) include time
  in skipped windows.

**Generate with zero-dollar suppression**
- When generation would return `null` because the result is an empty $0 invoice under
  suppression, it reports `NO_BILLABLE_ACTIVITY` for that window instead of a silent success.
  The batch result counts it as "nothing to bill" rather than generated.

### Non-functional Requirements

- The probe adds at most one batched query per list page. No per-row round trips.

## Data / API / Integrations

- No schema change expected: `recurring_service_periods` already supports `skipped` state and
  `skip` provenance. Confirm the edit/provenance columns hold a user note. If they don't, record
  the note in provenance metadata.
- REST/MCP: if recurring service period edit endpoints exist in the API registry, add skip and
  restore there too. Otherwise UI actions only for now.
- Accounting export: skipped periods produce no invoice, so nothing reaches QBO/Xero.

## Security / Permissions

- Skip and restore are gated by `billing.recurring_service_periods:manage_future`. The list's
  probe runs under the existing `billing:read`.

## Rollout / Migration

- No data migration. Existing stuck windows become skippable as soon as this ships.
- CE and EE both: recurring billing is CE code under `packages/billing` and `shared/`.

## Open Questions

- Should skipping an ended (due) period require `correct_history` rather than `manage_future`?
  The period is unbilled, so `manage_future` seems right. Confirm.
- Should a skipped window with late time arriving show a list hint ("1.5 h logged in a skipped
  period will bill next invoice")? Assumed no. The existing late-time notice covers it.

## Acceptance Criteria (Definition of Done)

- An ended hourly-only window with no approved time shows "No billable activity", not Ready, and
  is excluded from Select All.
- Preview or Generate on such a window shows the no-billable-activity message with dates. No
  arrears wording appears. The Skip button is present.
- Skip removes the window from the list, creates no invoice, and records a `skipped` revision
  with "Skipped by billing staff" provenance. Restore brings it back.
- Approved time later dated in the skipped window appears on the line's next invoice, marked
  late, and is not billed twice.
- Generate under zero-dollar suppression on an empty window reports nothing-to-bill instead of
  silently leaving the row Ready.
- The `EXPLAINED_PREVIEW_FAILURES` string match for `'Nothing to bill'` is gone, and the
  `engine-failure-identity` LEVERAGE marker is resolved or narrowed.
