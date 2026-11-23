# Auto-renewal and renewal drafts — what ships, and what it costs

Release notes for the change that makes renewal drafts usable and auto-renew actually renew.
Use this as the PR body / release note; the operator-facing decisions are at the end.

## What changes for an existing tenant

Every **fixed-term** contract whose *effective* renewal mode is `auto` — including one that only
inherits a tenant default of `auto`, chosen while auto-renew did nothing — now genuinely extends at
term end unless a non-renewing decision was recorded. The extension:

- moves `client_contracts.end_date` on by `renewal_term_months`, falling back to the length of the
  expiring term (new end = (old end + 1 day) + N months − 1 day, so a term ending 28 Feb renews to
  31 Mar, not 28 Mar);
- rolls the decision date, `renewal_cycle_end` and `renewal_cycle_key` with it;
- is recorded on the work item as a system action (`last_action = 'system_auto_renewal_extension'`,
  `last_action_by = null`);
- issues the `trigger_on_renewal` prepaid block for the new term, due on its first day;
- materializes the new term's `recurring_service_periods`, so the engine bills it.

The renewals queue shows this **before** it happens: fixed-term rows stay visible while the term
runs (an overdue decision is badged, not hidden), and the Renewal column reads
"Auto-renews &lt;date&gt; · N mo". Mark non-renewing remains available right up to the moment the
extension fires, and a recorded `non_renewing` always blocks it.

## When the extension fires, and what a missed run costs

The pass runs inside the renewal queue job (05:00) and fires in the window
`[max(decision due date, end date − 3 days), end date]`, in the **tenant business date**. It never
looks back: an assignment whose `end_date` has already passed is never extended.

With a **notice period of 0** the window collapses to the last day of the term. A single missed
05:00 run then costs:

1. the assignment lapses at midnight — every status reader derives `expired`;
2. the 01:30 forfeiture cron (`expiredHourBlocksHandler`) forfeits any prepaid block that still has
   minutes, the next morning;
3. the row appears on the read-only **lapsed auto-renew** list in the renewals queue.

It is never silently revived. **Recommendation: set a notice period ≥ 3 days for auto-renew
contracts that hold prepaid blocks**, so the lead window can absorb a missed run.

## Renewal drafts

"Create renewal draft" is now reachable from the renewals queue rows and from the lapsed list, and
it opens the draft it creates. The draft is a successor: it starts the day after the expiring term
ends, runs `renewal_term_months` (or the expiring term's length), and carries every line of the
source with its services, configuration, rates and provenance, pools, prepaid-block overlay and
unit-pricing state. PO fields stay reset; the billing profile carries over, at contract and at line
level.

Usage semantics carry over with everything else: a service that bills **one reported count per
period** stays period-total on the successor, with its tier bands. Where the mode (or its pricing)
was set prospectively — a dated `usage_measurement_revisions` row rather than the configuration row
— the state in force on the successor's **first day** is what is baked in; the source keeps its own
revision history, and a revision dated after the successor opens is the source's future, not the
successor's opening state.

`contract_pricing_schedules` are **not** copied — they are term-scoped step pricing the engine still
needs untouched on the source for its final periods — so the step in force at the draft's start date
is baked into the successor line's opening rate instead.

A row that already has a live linked draft shows a link to it with its dates and offers
**Replace renewal draft** instead of a second create; only that explicit action unlinks a draft (on
both sides), which protects a draft the operator has re-dated.

## Activation completes the renewal

Every path on which a contract carrying `renewal_of_contract_id` goes from draft to active now runs
one shared completion in the same transaction (`completeRenewalActivation`):

| # | Path | Entry point |
|---|------|-------------|
| a | UI "Set to Active" | `activateClientContractForBilling` → `activateClientContractAssignment` |
| b | REST assignment activation (`is_active: true`) | `ContractLineService.updateContractAssignment` → `activateClientContractAssignment` |
| c | UI contract header edit draft → active | `updateContract` → `applyContractHeaderUpdate` |
| d | REST `PUT /api/v1/contracts/{id}` | `ContractLineService.updateContract` → `applyContractHeaderUpdate` |
| e | Wizard finalize of a resumed draft | `saveContractWizard` header flip |

The two shared writers that can set a contract active are covered: `activateClientContractAssignment`
(`shared/billingClients/clientContracts.ts`) has exactly the callers (a) and (b);
`checkAndReactivateExpiredContract` (`shared/billingClients/contracts.ts`) only moves an **expired**
contract back to active and so can never take a draft live.

Completion waits for the successor's **own assignment** to be active, because only an active
assignment bills (`whereLiveRecurringContractLine`). Paths (c) and (d) can move the contract header
on its own and leave `client_contracts.is_active = false`; completion there returns
`no_successor_assignment` and changes nothing, so the work item stays open and the source term keeps
its (possibly auto-extended) end date until the assignment goes live on path (a) or (b), which then
completes the renewal in full. Closing the item on the header flip alone would have left the source
untruncated for good and billed the whole new term twice.

Completion re-owns prepaid blocks to the successor's matching lines, truncates the source term to the
day before the successor starts when they would otherwise overlap (so a negotiated successor
supersedes a system extension with no gap and no double billing), re-syncs the source's service
periods and completes the work item — from whatever status it was in, since activation is itself the
renewal decision. It refuses, rather than truncating, when an invoice (draft invoices included)
already covers source service past that boundary, or when the successor would start on or before the
term it renews; both messages tell the operator to adjust the draft's start date.

Because that work reads client-owned tables, the two contract-update entry points (c, d) now check
the caller's client scope (`createClientScopeContext().permits('client', …)`) before running. A
tenant with no published bundle assignment is unaffected.

## Operator decisions (not performed by this change)

- **Deploy ships the fix; nothing in it touches production data.**
- Decide whether to announce the behaviour change to tenants, and whether to review tenants whose
  default renewal mode is `auto` before their next term ends.
- The lapsed list shows every effective-auto assignment already past its end date (pre-fix silent
  stops, and any future outage miss). Per client, decide: create a renewal draft from the lapsed row,
  adjust its dates and activate it — or confirm non-renewal. **Back-billing a silent gap is a
  commercial decision per client; the pipeline will not do it.**
