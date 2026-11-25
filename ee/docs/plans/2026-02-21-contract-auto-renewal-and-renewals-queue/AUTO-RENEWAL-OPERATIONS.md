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
  and `CLIENT_CONTRACT_UPDATED`, actor `SYSTEM`, after commit — so whatever tells an MSP about a
  changed contract term tells them about a renewal too. The client-contract event **omits** `userId`
  rather than sending null: its payload schema types that field as an optional guid, and the parse
  the event bus runs sits inside the publish try/catch, so a null would be rejected, logged and
  dropped — no subscriber would run and the client-contract search index would keep the old end
  date;
- issues the `trigger_on_renewal` prepaid block for active lines within their authored window,
  due on the new term's first day; retries recheck line activation and dates;
- materializes the new term's `recurring_service_periods`, so the engine bills it.

**One term is one term.** The new term's length is measured from the start of the term that is
ending (`renewal_cycle_start`), never from the assignment's `start_date`, which the extension leaves
alone: without that, a 12-month contract with no `renewal_term_months` — the state of every
tenant-default auto-renew — would renew for 12 months, then 24, then 48. `renewal_term_months`,
when set, always wins; the fallback repeats whole months when the expiring term is an exact month
multiple and otherwise its day length.

A term authored as "the same day next year" (2 Jan 2026 – 2 Jan 2027) is **366 days** — a day more
than the year — so it is not a whole number of months and its end date walks forward a day at every
renewal. The end date is the last day *inside* the term: for a term starting 2 Jan 2026, enter
**1 Jan 2027**, or set `renewal_term_months` to pin the renewal to calendar months whatever the end
date says.

**Which stored cycle start counts.** The extension records `renewal_cycle_start`,
`renewal_cycle_end` and `renewal_cycle_key` atomically. A recorded start inside the assignment
is trusted when its end and `fixed-term:<end>` key match the current end date. Normalization
preserves that boundary; it does not reconstruct history from the latest term's length.
For example, 1–29 January 2026 repeats as 30 January–27 February. That new term is exactly
one clamped calendar month, so the following term is 28 February–27 March, not 58 days.
The same rule drives the job, draft dates and queue predictions. A stale evergreen key or
changed end date falls back to `start_date`; editing the assignment start invalidates the
recorded boundary. Later queue actions can overwrite `last_action` without losing it.
No migration or backfill is needed.

**A page load cannot stop a renewal.** `Contract.getAll` derives `expired` for the contract header
as soon as `end_date < now`, which is already true on the term's last day — exactly when the
extension fires — and ordinary report and billing-cycle screens persist that. The pass therefore
accepts a header reading `active` **or** `expired` (never `draft`, `terminated`, `archived` or
`published`) and takes the header back to `active` afterwards with the same shared writer a manual
end-date edit uses. **On the first run after deploy** this means an assignment whose header a page
load already flipped to `expired`, but whose term still has days to run, is extended and its header
set back to `active`.

**No separate switch.** The renewal mode *is* the switch: `manual` and `none` are never extended,
per contract or as the tenant default, and "Mark non-renewing" stops an individual renewal up to the
moment the extension fires. Like every other maintenance pass, the job itself runs for all tenants.
To turn auto-renew off for a contract, set its renewal mode to `manual` (it then ends unless someone
acts) or to `none`; for a whole tenant, change the default renewal mode in billing settings, which
every contract that follows the tenant default picks up; for one term only, use **Mark
non-renewing**.

**Two things a renewal now sets off.** `CONTRACT_UPDATED` fires on every auto-renewal with a
**SYSTEM** actor, so a tenant workflow subscribed to it — one that emails the client about a changed
term, for example — runs on renewals from now on, with no person behind it. And the `audit_logs` row
is written inside the extension's transaction: if that insert fails, the renewal it describes is
rolled back with it and retried on the next run, rather than a term moving with no record of it.

The renewals queue shows this **before** it happens: fixed-term rows stay visible while the term
runs (an overdue decision is badged, not hidden), and the Renewal column reads
"Auto-renews &lt;date&gt; · N mo". Mark non-renewing remains available right up to the moment the
extension fires, and a recorded `non_renewing` always blocks it.

## When the extension fires, and what a missed run costs

The pass runs inside the renewal queue job (05:00) and fires in the window
`[max(decision due date, end date − 3 days), end date]`, in the **tenant business date**. It never
looks back: an assignment whose `end_date` has already passed is never extended.

Assignment end dates include their last calendar day. The engine and both cadence materializers
convert them to an exclusive boundary of end + 1 day; authored line ends remain exclusive.
A source ending 31 December therefore covers that day, and a successor starting 1 January
continues coverage with no gap. No stored dates or historical invoices are rewritten.

An advance invoice can own a whole cycle while charging only its clipped activity window. On
extension, an already-invoiced, prorated cycle gets a separate due period for the newly renewed
remainder, with the original cycle retained as its proration denominator. Its invoice window is
the remainder itself, beginning on the first day of the renewed term. Already charged activity
is preserved; an unprorated full-cycle fee gets no additional charge. Ordinary synchronization
preserves these corrective periods. Successor activation clips or retires unbilled remainders
that the successor takes over and refuses invoice-linked overlapping activity, including draft
invoices. Historical billing gaps are never filled by this mechanism.

For day-length fallback terms shorter than the three-day lead, the recorded term must have
started before it can be extended again. A repeat run on the same business date cannot extend
several short terms. A renewal-block issuance temporarily blocked by a pending block or an open
issuance is retried using that recorded term's start, independently of queue normalization.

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
level. The assignment's credit draw-down opt-out also carries over verbatim, including explicit
false and null inheritance, so creating or replacing a successor cannot opt an excluded contract
into automatic credit application.

Hourly user-type rate overrides (`user_type_rates`) also carry over, with new row IDs and
the successor's configuration IDs. These overrides take precedence over the ordinary hourly
contract rate; decimal and zero rates are preserved. Source and successor configurations
are read through the production configuration loader and compared through the hourly charge
calculator in the renewal draft database suite.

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
stands in for. Every authored future line end is preserved, including one beyond the first
successor term: a subsequent auto-extension still stops billing at that boundary. Authored starts
after the successor opens are preserved too; earlier starts are clipped by the successor assignment.

A successor is a clone of the **live** contract, so it does not carry `template_contract_id`:
provenance runs through `renewal_of_contract_id` to the source instead. Carrying it would mark the
draft template-derived, and the setup wizard's resume re-clones the template for such a draft. For
the same reason the wizard **refuses a renewal draft** on both of its paths — loading one for resume
*and* saving one — because Finish Setup deletes every line and rebuilds the draft from the wizard's
smaller model, so calling the save directly would throw the clone away. Both point at the contract
page, where a successor is reviewed, re-dated and activated.

`contract_pricing_schedules` are **not** copied — they are term-scoped step pricing the engine still
needs untouched on the source for its final periods — so the step in force at the draft's start date
is baked into the successor line's opening rate instead.

A row that already has a live linked draft shows a link to it with its dates and offers
**Replace renewal draft** instead of a second create; only that explicit action unlinks a draft (on
both sides), which protects a draft the operator has re-dated.

A successor of a term that has **already lapsed** cannot open the day after an end date in the past
— activating that would back-bill the gap, which this change never does — so it opens **today**, and
the action says so where the operator clicked it: "this term had already ended, so the renewal draft
starts today (<date>) … review its dates before activating it".

## Activation completes the renewal

Every path on which a contract carrying `renewal_of_contract_id` goes from draft to active now runs
one shared completion in the same transaction (`completeRenewalActivation`):

| # | Path | Entry point |
|---|------|-------------|
| a | UI "Set to Active" | `activateClientContractForBilling` → `activateClientContractAssignment` |
| b | REST assignment activation (`is_active: true`) | `ContractLineService.updateContractAssignment` → `activateClientContractAssignment` |
| c | UI contract header edit draft → active | `updateContract` → `applyContractHeaderUpdate` |
| d | REST `PUT /api/v1/contracts/{id}` | `ContractLineService.updateContract` → `applyContractHeaderUpdate` |
| e | Wizard finalize of a resumed renewal draft | Refused before rebuilding; review and activate on the contract page |

The two shared writers that can set a contract active are covered: `activateClientContractAssignment`
(`shared/billingClients/clientContracts.ts`) has callers (a), (b), and the generic billing
assignment update described below;
`checkAndReactivateExpiredContract` (`shared/billingClients/contracts.ts`) only moves an **expired**
contract back to active and so can never take a draft live.

Additional assignment-writer inventory:

- Quick-add's atomic edit (`saveQuickAddContract`, PR #4520) uses
  `applyContractHeaderUpdate(trx, tenant, current, patch, actorUserId)` and publishes the
  returned `AppliedContractHeaderUpdate` through `publishContractHeaderUpdated` only after
  its header, preset copies and assignment commit. Renewal completion runs on that same
  transaction. The shared assignment creator still refuses a new active assignment for a
  renewal header; quick-add returns the translated instruction to use the existing
  assignment's Set to Active action, rolling back the entire save.
- `updateClientContractForBilling(..., { is_active: true })` now routes through the shared
  activation helper and completion, in one transaction with the client-scope check.
- `ClientContract.updateClientContract` in the clients package reaches the generic shared
  assignment writer. That writer refuses activation of a renewal without the dedicated
  transactional handoff; the action returns a translated instruction to use Set to Active.
- REST generic field updates exclude `is_active: true` and route it through path (b).
- Creating an already-active assignment for a renewal header is refused by the shared creation
  writer; activate its existing draft assignment instead.
- `checkAndReactivateExpiredContract` only reactivates expired headers, never draft headers.
  The wizard still refuses to rebuild a live-contract renewal clone, as documented above.

REST assignment saves synchronize prepaid issuances in the same transaction as completion
and recurring periods, matching the UI. Completion cancels the source's superseded opening
issuance; the successor schedules exactly one `renewal` issuance at its start when
`trigger_on_renewal` is enabled, and none when disabled. A repeated save creates no duplicate.

Completion waits for the successor's **own assignment** to be active, because only an active
assignment bills (`whereLiveRecurringContractLine`). Paths (c) and (d) can move the contract header
on its own and leave `client_contracts.is_active = false`; completion there returns
`no_successor_assignment` and changes nothing, so the work item stays open and the source term keeps
its (possibly auto-extended) end date until the assignment goes live on path (a) or (b), which then
completes the renewal in full. Closing the item on the header flip alone would have left the source
untruncated for good and billed the whole new term twice.

Completion is scoped to the client the successor belongs to: one contract can be assigned to several
clients, and renewing it for one of them must not truncate or complete another's term. The source
assignment whose `created_draft_contract_id` matches the successor wins over later active rows.
For legacy unlinked renewals, exactly one active source assignment must exist; ambiguity refuses
activation with a translated message rather than choosing an arbitrary term.

Source truncation publishes both `CLIENT_CONTRACT_UPDATED` and `CONTRACT_UPDATED` after commit,
so search indexes and subscribed workflows see the changed source end date as well as the successor.

Completion records prepaid-block ownership at the successor's start date in each reassignment
audit. Allocation uses the work date to resolve the owner, so activating a future successor
preserves source-term coverage and uninvoiced draws, including time approved after the handoff.
From the successor's first day, the same remaining minutes cover its matching line. No duplicate
block balance is created. Completion also cancels the expiring term's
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

The truncation guard checks both recurring-period invoice links and canonical invoice details
through their service configuration and invoice charge. Historical invoices were not backfilled
when the nullable ledger links were introduced, so the absence of a link does not permit truncation.
Invoice detail end dates are inclusive: coverage ending on the successor's first day blocks
activation; coverage ending the day before does not. The check is scoped to the source contract's
lines and the renewing client, and refusal rolls back the activation and prepaid ownership changes.

Because that work reads client-owned tables, every entry point that can start it checks the caller's
client scope (`createClientScopeContext().permits('client', …)`) first: the two contract-update
paths (c, d), "Set to Active" and the REST assignment activation (a, b), the generic billing
assignment update, the compatibility completion action, and creating or replacing a renewal draft. Each refusal carries a translation key and arrives where the user acted (HTTP 403 on
the REST paths). The REST contract-update gate resolves its subject from the request's verified
`userId` (`subjectFromServiceContext`), so a context that carries only ids is gated rather than
waved through. **Contract line edits are deliberately not gated here**: they are a pre-existing
surface this change does not touch, they neither re-own a prepaid block nor move another client's
term, and gating them would change behaviour for callers that have nothing to do with renewals. A
tenant with no published bundle assignment is unnarrowed and unaffected by any of this.

## Readers of a contract's end date

Three readers were asked about explicitly; none needed changing, and each for a stated reason.

- **The `contract.end` workflow date trigger** (`packages/jobs/src/lib/dateTriggers/sources/contractEnd.ts`)
  re-reads `client_contracts.end_date` on every scan and keys each occurrence by that date, so an
  extended term produces a fresh occurrence on its **new** end date. An occurrence already emitted
  for the old end date (a "contract ends in N days" trigger that fired before the renewal) stands:
  it was true when it was emitted and nothing retracts it, as for any trigger ahead of a date a
  person can also move by hand.
- **The contract expiration report** (`packages/reporting/.../contracts/expiration.ts`) filters live
  on `end_date` between today and +30/+90 days, so a renewed contract drops out of "expiring soon"
  on its own and the new end date is what every column shows.
- **The EE billing simulator snapshot** (`ee/server/src/lib/billing/simulator/snapshotContractToScenario.ts`)
  reads `clientContract.start_date` / `end_date` at snapshot time, so a scenario taken after a
  renewal carries the extended term; one taken before it is a snapshot of the term that was.

## Who may work the renewals queue

Every renewals-queue action now requires an **MSP** principal in the same tenant, on top of the
billing read/update permission: the permission catalog grants `billing:update` to the client-portal
Admin role, and this queue reads every client's terms and can stop or start a renewal for any of
them. Client-scope restrictions apply to the initial queue view and every lapsed continuation
page before pagination. The read-only lapsed list includes every past-end effective-auto
assignment, with no age cutoff, in pages of 100 eligible rows, newest first. The Next button
loads remaining rows. Manual, closed, or out-of-scope rows cannot consume the limit and hide
an older eligible auto-renewal.

## Operator decisions (not performed by this change)

- **Deploy ships the fix; nothing in it touches production data.**
- Decide whether to announce the behaviour change to tenants, and whether to review tenants whose
  default renewal mode is `auto` before their next term ends.
- The lapsed list shows every effective-auto assignment already past its end date (pre-fix silent
  stops, and any future outage miss). Per client, decide: create a renewal draft from the lapsed row,
  adjust its dates and activate it — or confirm non-renewal. **Back-billing a silent gap is a
  commercial decision per client; the pipeline will not do it.**
- **Renewal drafts created before this change** are the empty one-day kind the fix is about: no
  lines, starting *on* the old term's last day rather than after it. They are not rewritten. The
  queue row surfaces each one as a linked draft with its dates, and the thing to do is **Replace
  renewal draft** — the replacement is a real successor and the old draft is left unlinked and
  inert. Activating a legacy draft as-is instead would truncate the source to the day before the
  old end date; the truncation guard refuses that outright once any invoice (draft invoices
  included) already covers the source past that day, which is the usual case for a term's last
  month.


## Verification of the review corrections

Focused unit and rendered-component tests cover handoff coverage, prorated remainder coverage,
short-term repeat runs, issuance retry, source selection, after-commit notifications, completion
client-scope refusal, overdue rows, linked drafts, draft navigation and lapsed pagination.
The PostgreSQL suites additionally exercise create → extend → re-date → activate, generic
assignment activation, a pending block that later finalizes, actual next-day forfeiture ordering,
and more than 500 ineligible lapsed rows ahead of eligible results.

The follow-up verification reproduced the three reported PostgreSQL failures, then passed all
25 tests in `autoRenewedTermBilling.db.test.ts` and `renewalDraftClone.db.test.ts` against an
isolated `repro-pg-mc9` container and `renewal_check_mc9` database. The remainder tests now use
invoice generation's persisted-period selection and execution-window API, rather than the legacy
API that always uses the stored client cycle's dates. They also verify that an invoiced remainder
cannot be charged again. The draft-refusal test now matches the localized message without a raw
status interpolation and covers both closed statuses. Production behavior is unchanged by these
test corrections. The container and database were removed after verification; no shared
infrastructure, deployment, revival, backfill, or hosted PR update was involved.


## Review corrections

Renewal drafts retain authored line starts later than the successor opening. The extension
pass locks and rereads the assignment, header and tenant defaults before computing eligibility
and dates; concurrent mode, notice, term, activation or default changes are respected. Renewal
decision workflow occurrences use the same effective-mode normalization as the extension.

Initializing a missing cycle key is maintenance, not a new renewal decision. Maintenance
preserves non-renewal decisions and linked drafts, including on cycle changes, and refuses
to overwrite a decision or link changed after its scan. Only explicit replacement unlinks
a live draft. No schema change, stored-data rewrite, catch-up renewal or back-billing is added.

Review-fix verification: 96 PostgreSQL tests passed across `renewalDraftClone`,
`renewalActivationCompletion`, `prepaidBlockRenewal`, `autoRenewalExtension` and
`autoRenewedTermBilling` against disposable `repro-pg-mc9` / `renewal_check_mc9`.
The new cases cover future authored starts, concurrent eligibility changes under a real
billing lock, inherited-auto workflow occurrences, client-scoped pagination past 365 days,
and prepaid allocations and available minutes on both sides of a future handoff. The
null-mode legacy-read case is tested without a database write because the current schema
requires a non-null mode. Seventy focused queue, activation-wiring, job and workflow-source
tests passed; billing and jobs package TypeScript checks and `git diff --check` passed.
The disposable database and container were removed. No browser walkthrough, live workflow
delivery, Citus execution, production build, deployment or operator data action was performed.

## PR #4520 integration verification

The merged quick-add API and renewal header API now share one applied-update result and
an explicit actor argument. Header activation and renewal completion stay in the writing
transaction; quick-add and ordinary header edits publish only after commit. Focused tests
exercise rollback on completion refusal, the localized assignment-handoff refusal on
quick-add, ordinary quick-add success, and expired-header reactivation.

After reconciling the integration, 136 focused tests across 19 files passed, along with
the billing package's source and tooling-test TypeScript checks and whitespace checks.
The wizard fixture now identifies its MSP principal, and scheduling assertions preserve
linked drafts and non-renewal decisions as the approved behavior requires. Existing
PostgreSQL and browser evidence was reused; no database suite, browser walkthrough,
deployment, data revival or backfill was performed in this integration round.

## Review follow-up: successor identity, scope and dates

Create and Replace now acquire the tenant billing lock before reading the source link.
Assignment activation and header application acquire that same lock before their first
write, so draft creation, replacement, extension and activation serialize in one order.
Completion records the activated successor in the existing source link, including for
legacy unlinked renewals. A completed work item is idempotent only for that successor;
a different successor receives a translated refusal and its activation rolls back.
An open item already linked to a different successor is also refused. Existing rows are
not backfilled or repaired automatically.

All queue mutations enforce the source client's scope, including Mark renewing and
Mark non-renewing. The decision writers hold the billing lock while checking and updating
status, so their decision is ordered with the extension pass. Snooze, ownership changes,
non-renewal completion and ticket retries enforce the same scope restriction.

Evergreen draft anchors, queue cycle bounds, decision dates, overdue counts, snooze dates
and job maintenance use the tenant business date. At 01:00 UTC on November 26, a New York
November 25 anniversary still opens on November 25, rather than a year later. Expiration
report labels now call `normalizeClientContract`, just as the extension does: a legacy
raw-auto setting with tenant defaults enabled and no tenant mode resolves to Manual.

Validation in this round covered 42 PostgreSQL cases across the draft and activation
suites. This includes concurrent Create/Create and Create/Replace requests, sequential
and simultaneous legacy-successor activation, rollback of the rejected activation, and
out-of-scope decisions leaving status and audit fields unchanged. Focused unit/component
checks covered shared activation, header/quick-add transactions, queue permissions,
evergreen dates, seven report-mode combinations, job behavior, and widget/wiring paths.
Billing source/tooling-test and jobs TypeScript checks passed. The isolated `repro-pg-mc9`
container, its `renewal_check_mc9` database and Docker-created storage volume were removed. No shared database, browser
walkthrough, deployment, data revival or back-billing was performed.

## Review follow-up: activation principals and clone fidelity

Both assignment activation entry points now require an MSP principal in the authenticated
tenant before opening their writing transaction: `activateClientContractForBilling` and
`updateClientContractForBilling` when `is_active` is true. Their existing `client:update`
permission and client-scope checks remain required. A portal principal holding that permission
is refused even in a tenant without published authorization bundles, whose scope resolver
permits every client. Database tests exercise both real actions and compare contracts,
assignments, blocks and recurring periods before and after the refusal.

The shared configuration writer now writes hourly user-type overrides supplied by the live
reader. Clone coverage compares complete rows across lines, services, configurations, both
hourly tables, user-type rates, fixed/usage configuration, usage tiers, pools and members,
prepaid configuration, defaults, opening unit pricing and discounts. Only regenerated IDs,
timestamps and the intentional opening revision date/version are normalized. Nonempty
default metadata and fractional/zero hourly overrides are seeded explicitly.

This follow-up passed 85 focused tests: 29 unit/wiring tests, 19 activation database tests,
26 renewal draft database tests and 11 template-clone database tests. Billing source and
tooling TypeScript checks and `git diff --check` passed. Initial test setup/fixture errors
were corrected before those results. The database runs used only disposable
`repro-pg-mc9` / `renewal_check_mc9`; the container and its storage were removed afterward.
No browser walkthrough, deployment, shared database write or back-billing was performed.

## Required host Git handoff (still blocked)

The 942-file PR diff is caused by commit `59c6c4908a` copying a main-branch snapshot
without recording main as a merge parent. The cited opportunity/email migrations already
exist on current `origin/main` (`7ead18eb06`); deleting them would undo main's work. Their
contents, and the unrelated authentication, ticket, integration and CI files, are unchanged
relative to current main in the prepared worktree. Main's newer pricing-schedule changes
have been reconciled while preserving the renewal and quick-add integration.

The sandbox denied `index.lock` and `ORIG_HEAD.lock` writes in the parent checkout's Git
metadata. No commit was created and no broader permission was requested. Mission Control
must record the prepared integration with **both the existing card HEAD and origin/main
as parents**, then commit any remaining review fixes. A single-parent checkpoint is not
sufficient: it would retain the unrelated files in the PR's merge-base diff. Include the
restored main-owned files (already identical to main) and the new renewal authorization
test; preserve unrelated pre-existing untracked evidence without adding it to the PR.
No history reset, branch rebuild, force push or production action is needed.

The follow-up fetched main successfully, then `git merge --no-commit --no-ff origin/main`
failed to create `ORIG_HEAD.lock` with `Operation not permitted`. No merge or commit was
created; metadata writes were not retried. HEAD remains
`4af5549bcdfc6bd4ba36c67b8c040271251ae3ed`, and fetched main is
`7ead18eb06fd7e4704e5caece1798688af21dcc7`. All 68 files present on main but absent from
HEAD were checked byte-for-byte against the untracked worktree copies: all match main,
none are missing. Include those exact main-owned paths in the integration, not unrelated
untracked evidence. Include this round's `billingClientsActivationAuthorization.test.ts`
alongside the tracked renewal changes. Verify afterward that main is an ancestor and the
merge-base review diff contains only renewal changes. The ancestry finding remains open
until the host records that two-parent integration.

Suggested integration commit message:

```text
Merge main into contract renewal fixes

Record the reconciled main ancestry and preserve atomic quick-add saves.
Keep the review diff scoped to renewal behavior and its regression tests.

The White Rabbit keeps one successor on the calendar. 🐇 📅
```

## Review follow-up: effective owners and renewal labels

The MSP prepaid-block panel and prepaid balance alert evaluator now reuse allocation's
`blockOwnerAtDate` expression. Both resolve the current owner on the tenant's business
date, so activating a future successor preserves the source's visible balance and its
low-balance/exhaustion alerts until the successor starts. Alert selection joins the
configuration and active assignment of that effective owner, not the future owner
stored on the block. At the boundary the successor's balance and alert policy take
over. Existing bucket-alert date behavior is unchanged.

Upcoming renewal predictions now omit `auto_renews_on` and `auto_renews_until` for
non-renewing and completed items. Their Renewal cell displays the recorded decision.
A day-length fallback term displays its computed end date alongside the renewal date;
month terms retain their month count. The end-date label is present in all 11 locales.
The client license portal now joins tenant billing defaults and uses
`normalizeClientContract`, matching the extension job for inherited and explicit modes.

Validation for this follow-up: 114 distinct tests passed across eight focused files,
including 52 PostgreSQL draft/activation tests. New database cases exercise both
low-balance and exhausted blocks before and after midnight in New York (including
UTC having already crossed the boundary), source versus successor alert policies,
repeat-scan deduplication, and day-length predictions for all five queue statuses.
Seven portal tests cover effective-mode/default combinations. Billing source type
checking, translation/placeholder parity and `git diff --check` passed. The final
prepaid-reader adjustment was rechecked with the 21 activation database cases and
five alert contract tests. An initial missing required test-fixture field was corrected
before the passing database runs.

Only the disposable `repro-pg-mc9` container and its `renewal_review_mc9` database were
used; both were removed, with no persistent Docker volume. Temporary test configuration
and secret-provider directory were removed. No browser walkthrough, full-suite/CI
polling, shared infrastructure write, production action, revival or back-billing occurred.

The ancestry finding is still **blocked**, not fixed by these reader changes. The
attempted `git merge --no-commit --no-ff origin/main` was denied at `ORIG_HEAD.lock`
in the parent checkout's metadata. No metadata retry, commit or push was attempted.
Current HEAD remains `635b38eb8d` and `origin/main` is `7ead18eb06`; their three-dot
diff still contains 943 files. Mission Control must record the two-parent integration
described above and commit this follow-up from the host. Preserve main-owned files
and pre-existing untracked evidence; do not substitute another single-parent snapshot.

Suggested follow-up commit message:

```text
Fix renewal visibility across billing readers

Resolve prepaid balances and alerts at their dated ownership boundary.
Respect renewal decisions and show full terms and effective portal modes.

The White Rabbit keeps each balance on its proper date. 🐇 📅
```


## Reviewer follow-up: term boundaries, REST issuance and remaining owner reads

The calendar-shape boundary validator has been removed. Existing cycle identity now supplies
the current term boundary directly. Draft creation selects all three cycle fields, and a
manual assignment-start edit clears the old boundary. Regression coverage runs the reported
January 1–29 sequence through multiple job renewals, draft creation and queue prediction.

The client portal balance list, MSP client block list and block detail drawer, and prepaid
usage report now resolve `blockOwnerAtDate` on the tenant's calendar date. Returned owner IDs
match the displayed labels. Portal burn history resolves the owner at each entry's work date,
so historical burns do not change contracts after a handoff. The tests exercise both sides of
New York midnight, including the hours when UTC is already on the next date.

The REST assignment activation test executes `ContractLineService.updateContractAssignment`
against PostgreSQL, alongside the UI path, with the renewal trigger both on and off. It checks
source truncation/completion, block re-ownership, cancellation of the superseded issuance,
successor opening issuance and repeat-save idempotency.

Validation: 183 distinct focused tests passed across 15 files (84 unit/wiring tests and
99 PostgreSQL cases). This includes repeated fallback renewals, draft/queue agreement,
REST/UI issuance parity, dated balances/detail/history, existing clone fidelity,
authorization, activation guards, prepaid forfeiture ordering and post-renewal billing.
Billing source/tooling, jobs and client-portal TypeScript checks passed, as did
`git diff --check`. Initial test-harness and incomplete cycle-fixture failures were corrected
before the final passing runs. No full suite or CI polling was used.

Only disposable `repro-pg-mc9` / `renewal_review_mc9` was used. The container, database and
its temporary storage were removed, along with the temporary Vitest configuration and
secret-provider directory. No production/shared database writes, browser walkthrough,
deployment, backfill, revival or back-billing occurred. Existing browser evidence is reused;
the unrelated report-pagination and missing payment-provider-table findings remain outside
this change.

### Git integration remains a host action

This round attempted `git fetch origin main`; the sandbox denied writing
`.git/worktrees/alga-psa-mc9/FETCH_HEAD` in the parent checkout. No metadata write was retried,
and no commit or push was attempted after that denial. A read-only `git ls-remote` confirms
main is still `7ead18eb06fd7e4704e5caece1798688af21dcc7`, matching local `origin/main`.
HEAD is `30c7c8b7af`. Main is still not its ancestor, and the three-dot diff still contains
947 files. **Reviewer finding 4 remains blocked until the host records the integration.**

All 68 main-owned files absent from HEAD still exist byte-for-byte in the worktree. The
worktree's actual content differs from main in 95 renewal implementation, test, translation
and operations-document paths; unrelated upstream migrations are unchanged. Do not delete
upstream files or replace this branch. Mission Control must include those 68 main-owned
paths and record the prepared integration with both existing HEAD and main as parents,
preserving these review fixes and other existing work. Then verify main is an ancestor and
review the resulting three-dot diff. Another single-parent snapshot will not resolve this.

Suggested review-fix commit message (after recording main integration):

```text
Fix renewal boundaries and prepaid handoffs

Trust recorded term boundaries across calendar changes. Synchronize REST
renewal issuances and show prepaid ownership at its effective date.

The White Rabbit keeps January's renewal on its own page. 🐇 📅
```


## Current review follow-up: normal merge and renewal readers

The host preserved the 68 main-owned files in `17fd4962a7` and started the normal merge
of `origin/main` (`7ead18eb06`). The three conflict files are resolved in the worktree:
`contractWizardActions.ts`, `contractUpdate.ts`, and `readCoveragePinned.ts`. The shared
`applyContractHeaderUpdate` retains main's applied-result shape and accepts the actor;
renewal completion and expired-header reactivation occur in the writing transaction,
and `publishContractHeaderUpdated` runs after commit. Quick-add retains its atomic
header/preset/assignment save. The read-coverage exception for assignment updates stays
removed because that path now checks client scope.

The additional review fixes are:

- Renewal clones preserve every authored future line termination, including an end beyond
  the first successor term. The database regression creates the draft through the real
  action and verifies that the engine's billing window stays capped after a later extension.
- Workflow contract picker values resolve the effective renewal mode with tenant defaults,
  matching scheduled renewal-decision events. Database tests compare the picker, Run dialog
  occurrence builder and scheduler for inherited, explicit and absent tenant defaults.
- Prepaid replenishment treats effective auto-renewals as continuing unless the work item
  is non-renewing or completed. Both line top-ups and client-wide credit retain their
  policies, while actual terminations remain suppressed. Eligibility and issuance dates
  use the tenant business date. Database tests cover all open statuses, explicit overrides,
  recorded decisions with overdue notice dates, mixed client assignments and New York
  midnight before UTC's next date would have incorrectly hidden the assignment.

Validation: 81 focused tests passed across six files, including 34 draft-clone cases,
17 quick-add atomic-save cases, four header-transaction cases, three quick-add renewal
activation cases, 17 replenishment cases and six workflow picker/scheduler cases.
Billing source and tooling TypeScript checks passed. The first test attempt used an
incorrect temporary configuration path; the first database run exposed missing required
fixture fields and template defaults, corrected before the affected suites passed.
Prior card evidence covers unchanged engine, extension, activation and UI behavior;
no full suite, CI polling or repeated browser walkthrough was performed.

Before recording the merge, the endpoint worktree diff against main contains 98 tracked
paths plus the new workflow database test, all renewal implementation, related readers,
tests, translations or this operations note. There are no endpoint changes to migrations
or CI. The current three-dot diff still has 1,017 files because main is not yet an ancestor
of HEAD; it cannot serve as the final scoped PR review until the two-parent merge is committed.
Preserve the existing untracked browser evidence. Do not replace the merge with a snapshot.

The requested stage/commit attempt was denied at
`/Users/natalliabukhtsik/Desktop/projects/alga-psa/.git/worktrees/alga-psa-mc9/index.lock`
(`Operation not permitted`). No metadata write was retried and nothing was pushed.
`MERGE_HEAD` remains `7ead18eb06fd7e4704e5caece1798688af21dcc7`; the conflict markers are
resolved on disk, but the index still needs the host to stage those resolutions.
Mission Control must commit the existing normal merge, verify main is an ancestor, and
review `origin/main...HEAD`. That ancestry verification remains blocked until the host commit.

The disposable `repro-pg-mc9` container and its `renewal_review_mc9` database have been
removed. Its database storage was a tmpfs; no persistent volume or shared database was
created. Temporary configuration and logs from this follow-up were removed. No production
action, deployment, revival or back-billing occurred.

Prepared merge commit message:

```text
Merge main and align renewal billing readers

Preserve atomic contract saves and transactional renewal activation while
integrating main. Carry future line ends and resolve effective renewal
modes consistently in workflow tests and prepaid replenishment.

The White Rabbit keeps each renewal on its appointed date. 🐇 📅
```

## Review follow-up: prepaid line windows and expiration notices

Renewal block scheduling now checks each line's authored window at the new cycle start:
`start_date <= cycle start < end_date`, with missing bounds open-ended. This check lives
in the shared scheduler, so both the auto-extension transaction and subsequent retry
passes exclude ended lines and lines that have not started. Retrying after a pending
block clears rechecks the window before creating an issuance.

Expiration notifications now resolve the block's owner using `blockOwnerAtDate` on the
tenant's business date. Activating a future successor therefore keeps the source's
contract name in notices until the effective handoff, matching the portal and balance
alerts. The notification threshold and block expiration date are unchanged.

Validation: all 68 focused PostgreSQL tests passed across auto-renewal extension,
prepaid renewal scheduling/activation, evergreen renewal handling and expiration jobs.
Nine new regression cases cover authored line boundaries, retry after termination,
December expiration before a January handoff, and both sides of New York midnight.
Billing source/tooling and jobs TypeScript checks passed. The earlier host integration
is now recorded: `origin/main` is an ancestor of HEAD. Existing plan implementation and
documented wizard/lapsed-draft decisions remain unchanged.

The disposable `repro-pg-mc9` container and its `renewal_review_mc9` database were
removed; storage was tmpfs. No shared database, deployment, revival, back-billing,
browser walkthrough, full-suite run or CI polling was performed.

The commit attempt was blocked at the parent checkout's `index.lock` (`Operation not
permitted`). No metadata write was retried or push attempted. Mission Control should
commit these five prepared files from the host, preserving the existing untracked
browser evidence. Suggested commit message:

```text
Fix prepaid renewal windows and notice owners

Respect authored line dates when scheduling renewal blocks, including
retries. Resolve expiration notice ownership on the tenant business date
so future successor activation does not rename the current contract.
Cover both fixes with database regressions and update the release notes.

The White Rabbit delivers each block notice on its proper date. 🐇 📅
```

## Review follow-up: prepaid invoice readers and inclusive ends

The billing engine now resolves both prepaid coverage and consumption ownership at
an entry's work date, using the same reassignment history as allocation. Activating
a successor therefore preserves coverage for approved, uninvoiced source-term work
and preserves holds on pending blocks. The invoice regression activates through the
UI action, calculates the source invoice, and persists its charges: purchased time
is recorded at zero, only the 30-minute overage is charged, and pending-block work
remains uninvoiced.

Service-period repair now converts the inclusive assignment end to the shared
exclusive boundary for both client and contract cadence, and clips contract-cadence
coverage to that boundary. Line validation accepts an authored exclusive end on the
day after the assignment's last day. A one-day fallback renewal can schedule its
renewal block when the new term starts and ends on the same day; authored line ends
remain exclusive and repeat runs still produce no duplicate issuance.

These changes address all four findings on `33b4ad630a`. They preserve the earlier
explicit draft replacement, wizard refusal, activation guards, no-lookback rule,
durable audit/events, and dated expiration-notice ownership. No schema change,
stored-data rewrite, operator action, deployment or back-billing is included.

Validation: 122 focused tests passed across six suites (including 98 tests in the
unchanged passing suites and the corrected 24-test prepaid renewal suite). The old
renewal test asserted the now-rejected exclusive assignment end; it now checks ends
before, on and after the cycle start, including idempotency. Billing source and
tooling TypeScript checks and `git diff --check` passed. The disposable
`repro-pg-mc9` container and `renewal_review_mc9` database were removed. Existing
browser evidence was preserved; no browser run or CI polling was needed for these
backend changes.

Commit handoff: staging was denied at the parent checkout's `index.lock`
(`Operation not permitted`). No Git metadata write was retried and nothing was
pushed. Mission Control can commit the ten changed files, preserving the existing
untracked browser evidence, with:

```text
Fix renewal billing ownership and end dates

Resolve prepaid invoice coverage by work date after renewal activation.
Align repair, line validation and renewal issuance with inclusive term
ends, with invoice and one-day renewal regressions.

The White Rabbit keeps prepaid hours on their rightful dates. 🐇 📅
```

## Review follow-up: inactive lines, coverage audit and successor policies

Renewal issuance selection now excludes inactive lines and rechecks activation after
acquiring the prepaid configuration lock. Deactivation while waiting for that lock,
or before retrying a renewal previously blocked by a pending block, prevents a new
purchase. Block ownership transfer behavior is unchanged.

The read-only contract-cadence coverage audit includes the assignment's last day and
requires service periods through end + 1 day. Coverage ending at the audit date is
exhausted, because service-period ends are exclusive. The operational SQL example
uses the same boundaries.

Creating or explicitly replacing a renewal draft preserves assignment ticket policy,
board, status, priority and assignee overrides, plus all four prepaid replenishment
overrides. Null inheritance and a zero-day replenishment horizon remain intact; PO
fields still reset. Existing linked drafts remain untouched unless explicitly replaced.

Validation: 113 PostgreSQL tests passed across draft cloning, prepaid renewal,
auto-extension and coverage audit suites, plus 26 focused date, activation and wiring
tests. Billing source/tooling and jobs type checks passed. Tests used only the disposable
`repro-pg-mc9` container and `renewal_review_mc9` database. No shared infrastructure,
production data, deployment, revival or back-billing was involved. Existing browser
evidence is reused for this backend-only follow-up.

The disposable container and its tmpfs database storage have been removed, along
with the temporary test configuration and secret-provider directory. `git diff
--check` passed. The requested commit could not be created because staging was
denied at the parent checkout's `index.lock` (`Operation not permitted`). No Git
metadata write was retried and nothing was pushed. Mission Control should commit
the nine changed files, preserving the pre-existing untracked browser evidence.
