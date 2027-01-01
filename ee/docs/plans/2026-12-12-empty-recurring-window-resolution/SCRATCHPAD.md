# Scratchpad: empty-recurring-window-resolution

## Origin
- 2026-12-12, Robert: an ended month on a T&M line showed Ready; preview said "can only be invoiced after the service period ends". The client simply had no time dated in that month (time on either side, none inside).

## Discoveries
- Error path: engine returns zero charges -> `throw new Error('Nothing to bill')` in `packages/billing/src/actions/invoiceGeneration.ts` (preview ~2511, generate ~3805) -> `EXPLAINED_PREVIEW_FAILURES` in `invoiceGenerationActionErrors.ts` maps it to NOTHING_TO_BILL with arrears copy. String match is flagged `LEVERAGE: friction engine-failure-identity`.
- Hourly window filter: `billingEngine.ts` ~6050: approved, uninvoiced, billable_duration > 0, start_time in [periodStart, periodEnd), plus carried windows from `loadCarriedWindowsForLine`.
- Carried windows only come from invoice-claimed periods (`lateHourlyTime.ts` `loadInvoiceClaimedWindows`). A skipped period must join that set or time later dated inside it never bills.
- Zero-dollar path runs BEFORE the charges.length check in generate: with suppress_zero_dollar_invoices and no persistable content it returns null and the period stays unbilled (row stays Ready forever). Suppression off -> $0 invoice clears it.
- Skip domain op already exists: `shared/billingClients/skipOrDeferRecurringServicePeriod.ts`, permission rules in `recurringServicePeriodMutations.ts` (generated/edited/skipped allowed; locked/billed refused). Not wired to any server action or UI.
- `skipped` already excluded from due selection: `DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES` = generated, edited, locked (`packages/types/src/interfaces/recurringTiming.interfaces.ts`).
- Persisting revisions: regeneration/repair already write `recordsToSupersede` (`contractCadenceServicePeriodMaterialization.ts`, `recurringServicePeriodActions.ts`). Reuse that path.
- Permissions: resource `billing.recurring_service_periods`, actions view / manage_future / regenerate / correct_history (migration 20260318194500).
- Due listing: `getAvailableRecurringDueWork` in `packages/billing/src/actions/billingAndTax.ts`.

## Decisions
- Probe is one shared predicate module used by both engine loaders and the list (no second copy of the time/usage filters).
- Skip re-checks the probe in-transaction to avoid orphaning time approved between list and click.
