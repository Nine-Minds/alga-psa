# Follow-up: honour whole-multiple frequencies under client cadence (Option 2)

Status: **not started.** Written up as the follow-up to the shipped Option 1
("Contract billing frequency is ignored when invoicing on the client schedule").
Option 1 made the chosen frequency the billed frequency by removing the choice
under client cadence: a client-cadence line now stores the client's billing
cycle, the rate is stated as per client billing period, and a divergent
frequency is either routed to the contract's own cadence or refused. This
document is the richer product Option 1 deliberately did not build.

## What it would do

Under client cadence, honour a chosen frequency when it is a whole multiple of
the client's cycle: a quarterly line on a monthly client appears on every third
invoice, in advance or arrears per its billing timing. A quarterly line on a
quarterly client is unchanged; a quarterly line on a weekly client is still not
a whole multiple and stays out of scope.

## Why it was not taken now

The card's rule was: take Option 2 only if it fits the existing client-cadence
service-period model without a second scheduling mechanism. It does not. The
client-cadence path assumes one service period per client billing window, in
three places that each have to learn "N windows per period":

1. `shared/billingClients/clientCadenceScheduleRegeneration.ts` /
   `materializeClientCadenceServicePeriods.ts` generate one row per client
   billing window. They would need multiple-aware generation producing one row
   per N windows, with `invoice_window_start/end` assigning that row to exactly
   one of the N windows. The persisted `recurring_service_periods` row already
   carries that pair, so the storage model is sufficient — the generators are not.
2. `buildRecurringChargeTimingSelection` hand-builds exactly two client-cycle
   periods around the invoice window. Without a matching canonical derivation,
   the advance rule in `selectDueServicePeriodsForInvoiceWindow` would find the
   same quarterly period overlapping all three monthly windows and bill it three
   times — the very defect Option 1 fixed, reintroduced by the fix for it.
3. Gap detection and repair (`arrearsOnlyLineGaps`, the "repair required" state
   on the invoicing screen) count a missing row per client window. A legitimately
   absent row in 2 of every 3 windows would read as a permanent gap.

## What it needs

- Multiple-aware generation in `clientCadenceScheduleRegeneration.ts` and
  `materializeClientCadenceServicePeriods.ts`: period length = N client windows,
  with one assigned invoice window per period.
- A matching canonical derivation in `buildRecurringChargeTimingSelection`, so
  the due-period selection agrees with what was materialized (and the advance
  rule cannot bill an overlapping period more than once).
- Rollout-guard parity: `cadenceOwnerRollout` and the client-cadence authority
  boundary must treat a multiple-frequency line the same as a plain one.
- Gap detection and repair that count per PERIOD, not per client window
  (`arrearsOnlyLineGaps`, `repairAllClientCadenceServicePeriodsForTenant`).
- Billed-through readers (`billedClientCadenceRecurringPeriods`,
  `legacyBilledThroughEnd`) must keep preserving billed rows when the multiple
  changes.
- Anchor rules for an assignment that starts mid-multiple: which window of the N
  the first (partial or full) period lands in, and how proration interacts.
- Fallback rules when a client cycle change breaks the whole-multiple invariant
  (monthly → bi-weekly leaves a quarterly line with no whole multiple). Candidate:
  refuse the cycle change for those lines, or convert them to contract cadence —
  either way it must be an explicit, surfaced decision, never a silent rebill.
- Authoring: the frequency control returns under client cadence, restricted to
  whole multiples of the client's cycle, with the preview showing which invoice
  of the N carries the charge.
- Reporting: `contractMonthlyValue` normalizes a multiple-frequency line by its
  own frequency again (Option 1 made it normalize by the client's cycle).

## What Option 1 already put in place for it

- `shared/billingClients/clientCadenceFrequencyRule.ts` is the single definition
  of "what a frequency means under client cadence". Option 2 changes the rule in
  one file instead of in every authoring path.
- `resolveClientCadenceFrequencyIntent` already classifies an authored frequency
  against a client cycle; it gains a third outcome ("whole multiple, honour it").
- `listClientCadenceFrequencyMismatches` is the inventory of lines that would
  change behaviour under Option 2, so the rollout can be sized before it starts.
- `effectiveBillingCadence` is now the one answer every reader takes for "what
  cadence does this line bill on", including the bucket-usage period and rollover
  fallback. Option 2 makes that function return the multiple-aware period instead
  of the client's cycle, rather than chasing readers again.
- A line with invoiced history can only re-label its frequency, never move its
  cadence owner. Option 2 inherits that boundary: a multiple can be introduced
  only where no invoiced period would move.
