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
- rolls the decision date, `renewal_cycle_end` and `renewal_cycle_key` with it, and records the
  rolled term's own first day in `renewal_cycle_start`;
- is recorded on the work item as a system action (`last_action = 'system_auto_renewal_extension'`,
  `last_action_by = null`) **and** as an append-only `audit_logs` row
  (`operation = 'contract_auto_renewal_extension'`, `user_id = null`, old → new end in
  `changed_data`), because the work item's `last_action*` fields are a single slot the next action
  overwrites;
- publishes the same two events a person moving the end date by hand publishes — `CONTRACT_UPDATED`
  and `CLIENT_CONTRACT_UPDATED`, actor `system`, after commit — so whatever tells an MSP about a
  changed contract term tells them about a renewal too;
- issues the `trigger_on_renewal` prepaid block for the new term, due on its first day;
- materializes the new term's `recurring_service_periods`, so the engine bills it.

**One term is one term.** The new term's length is measured from the start of the term that is
ending (`renewal_cycle_start`), never from the assignment's `start_date`, which the extension leaves
alone: without that, a 12-month contract with no `renewal_term_months` — the state of every
tenant-default auto-renew — would renew for 12 months, then 24, then 48. `renewal_term_months`,
when set, always wins; the fallback repeats whole months when the expiring term is an exact month
multiple and otherwise its day length (a term authored as "the same day next year", 2 Jan 2026 –
2 Jan 2027, is 367 days and walks forward a day each renewal — set `renewal_term_months` to pin it
to calendar months).

**A page load cannot stop a renewal.** `Contract.getAll` derives `expired` for the contract header
as soon as `end_date < now`, which is already true on the term's last day — exactly when the
extension fires — and ordinary report and billing-cycle screens persist that. The pass therefore
accepts a header reading `active` **or** `expired` (never `draft`, `terminated`, `archived` or
`published`) and takes the header back to `active` afterwards with the same shared writer a manual
end-date edit uses.

**No separate switch.** The renewal mode *is* the switch: `manual` and `none` are never extended,
per contract or as the tenant default, and "Mark non-renewing" stops an individual renewal up to the
moment the extension fires. Like every other maintenance pass, the job itself runs for all tenants.

The renewals queue shows this **before** it happens: fixed-term rows stay visible while the term
runs (an overdue decision is badged, not hidden), and the Renewal column reads
"Auto-renews &lt;date&gt; · N mo". Mark non-renewing remains available right up to the moment the
extension fires, and a recorded `non_renewing` always blocks it.

## When the extension fires, and what a missed run costs

The pass runs inside the renewal queue job (05:00) and fires in the window
`[max(decision due date, end date − 3 days), end date]`, in the **tenant business date**. It never
looks back: an assignment whose `end_date` has already passed is never extended.

A term that ends mid-billing-period keeps billing exactly once across the extension: service periods
are whole billing cycles and are never split at the end date, so the days between the old end and
the next cycle boundary sit inside the period the invoice run already claimed, and regeneration
(which starts at the billed boundary) neither drops them nor claims them again.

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

Discounts carry over too, so a draft and an in-place extension bill alike: the line-scoped
(`contract_line_discounts`) and assignment-scoped (`contract_discount_assignments`) discounts still
in force on the successor's first day are copied as new independent definitions of the same terms
(the engine's own half-open in-force rule decides), and the source keeps its own to its last day. An
inactive discount, or one whose end has passed by then, is spent and is not copied.

A line the MSP **ended inside** the expiring term is not cloned: an in-place extension leaves such a
line ended, so resurrecting it on the successor would make the draft bill more than the extension it
stands in for.

A successor is a clone of the **live** contract, so it does not carry `template_contract_id`:
provenance runs through `renewal_of_contract_id` to the source instead. Carrying it would mark the
draft template-derived, and the setup wizard's resume re-clones the template for such a draft. For
the same reason the wizard now **refuses to resume a renewal draft** at all — Finish Setup deletes
every line and rebuilds the draft from the wizard's smaller model — and points at the contract page,
where a successor is reviewed, re-dated and activated.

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

Completion is scoped to the client the successor belongs to: one contract can be assigned to several
clients, and renewing it for one of them must not truncate or complete another's term.

Completion re-owns prepaid blocks to the successor's matching lines, cancels the expiring term's
`renewal`/`contract_start` block issuances that fall past its new end — the extension scheduled one
for the term the successor has just taken over, and the successor issues its own — truncates the
source term to the day before the successor starts when they would otherwise overlap (so a negotiated successor
supersedes a system extension with no gap and no double billing), re-syncs the source's service
periods and completes the work item — from whatever status it was in, since activation is itself the
renewal decision. It refuses, rather than truncating, when an invoice (draft invoices included)
already covers source service past that boundary, or when the successor would start on or before the
term it renews; both messages tell the operator to adjust the draft's start date, and both arrive
where the operator acted: a translated action error on "Set to Active", the header edit and the
wizard finalize, and HTTP 422 (not 500) on both REST paths. The renewal queue's own refusals —
create/replace draft, and completing a renewal whose successor assignment is still inactive — are
translated action errors too, in all 11 locales.

Because that work reads client-owned tables, the two contract-update entry points (c, d) now check
the caller's client scope (`createClientScopeContext().permits('client', …)`) before running. A
tenant with no published bundle assignment is unaffected.

## Who may work the renewals queue

Every renewals-queue action now requires an **MSP** principal in the same tenant, on top of the
billing read/update permission: the permission catalog grants `billing:update` to the client-portal
Admin role, and this queue reads every client's terms and can stop or start a renewal for any of
them. The read-only lapsed list is bounded as a review queue, not an archive — terms that ended in
the last 365 days, at most 100 rows, newest first, and it says so when there was more.

## Operator decisions (not performed by this change)

- **Deploy ships the fix; nothing in it touches production data.**
- Decide whether to announce the behaviour change to tenants, and whether to review tenants whose
  default renewal mode is `auto` before their next term ends.
- The lapsed list shows every effective-auto assignment already past its end date (pre-fix silent
  stops, and any future outage miss). Per client, decide: create a renewal draft from the lapsed row,
  adjust its dates and activate it — or confirm non-renewal. **Back-billing a silent gap is a
  commercial decision per client; the pipeline will not do it.**
