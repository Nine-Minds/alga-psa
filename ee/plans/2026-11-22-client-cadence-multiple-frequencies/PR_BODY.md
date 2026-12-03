# Bill and report the client's actual cadence

A quarterly 900.00 fixed line on a monthly client invoices 900.00 every month under
client cadence, while the old monthly valuation reported 300.00. Option 1 makes
that behavior explicit: client-cadence rates are per client billing period, and
reports normalize by the client's cycle. Engine invoice amounts and the supported
contract-anniversary schedules are unchanged. There is no data migration.

Preview authorization review: both cadence-change entry points now require an
MSP principal with `billing:read` before accessing client data, and retain client
scope narrowing. All 41 tests across four focused suites passed, including
unauthorized internal and portal callers, allowed MSP callers, and scoped
refusals. Billing application and tooling TypeScript checks passed. No schema
changed, so generated API artifacts remain unchanged.

## Authoring and existing contracts

- The wizard, quick-add, custom-line dialog, template wizard, line editor and
  previews show the effective cycle and explain how to use the contract's own
  schedule for another frequency. Frequency overrides apply only to contract
  cadence. The line editor supports selecting that frequency and resolving a
  flagged legacy mismatch. The Hourly and Usage steps hold one Alternate Billing
  Frequency control for a family whose frequency is stored per line, and the save
  writes the line's own value, so that control now reads and writes those lines:
  a resumed quarterly line states quarterly there instead of an empty "same as
  contract", and choosing Monthly is what gets billed. A resumed Hourly or Usage
  line whose stored frequency is not the client's cycle also reaches the draft
  frequency question, which both answers now settle. A Prepaid Block entry
  belongs to that family and carries its own frequency, which the save reads
  before the group field, and its editor has no frequency field — so that one
  control reads and writes the block entries too: a resumed quarterly
  contract-cadence block states quarterly, and picking Monthly stores monthly
  instead of being discarded.
- **Contract cadence can only be chosen at a frequency it can schedule.** It
  materializes service periods for monthly, quarterly, semi-annual and annual
  only, so moving a weekly or bi-weekly line onto it used to retire that line's
  client-cadence periods and create none — the engine then refused the charge.
  The line editor now holds no unsupported value, says why, and keeps Save
  disabled until a supported frequency is chosen; the shared policy raises a
  typed refusal (REST: 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` with
  `error.details.contractCadenceSupported: false`) for any request that authors
  such a frequency or moves a line onto contract cadence while one is stored. An
  untouched line keeps its stored frequency, so legacy rows stay editable. The
  template-lines step offers only schedulable frequencies, and a template line
  already stored weekly or bi-weekly on the contract's own schedule blocks the
  clone with that message instead of copying a line that never invoices.
- **The header and contract-list Billing Frequency come from the lines'
  effective schedules, not `contracts.billing_frequency`.** Quick Add records
  the client's cycle on the header because it authors client-cadence lines by
  default, so a quarterly preset taken onto the contract's own schedule showed
  a quarterly line under a Monthly label. The stat now names the client's cycle,
  a single contract-cadence frequency, or "Mixed" when the lines disagree, and
  falls back to the stored value only when there is nothing to derive from. Only
  the lines that can bill feed it: an inactive line generates no service period
  and no invoice item (the engine's eligibility rule skips it), so a disabled
  quarterly line beside an active monthly one no longer reads as "Mixed" on the
  header, in the contract list or in the EE document-assist billing fact. The
  contract's line-count stat still counts every configured line. The
  header's Billing Frequency **select** is likewise offered only on a contract
  with no lines: with lines on the contract's own schedule it is replaced by what
  those lines bill and a pointer to the Contract Lines tab, because saving it
  wrote a column the engine never reads (a quarterly line stayed quarterly while
  the header said Annually). A header save still never rewrites a frequency the
  user did not edit.
- The shared authoring policy distinguishes requested changes from stored values.
  Unrelated edits and payloads repeating stored cadence/frequency leave legacy
  mismatches editable and preserve the stored frequency byte-for-byte.
- Dormant assigned lines without materialized periods remain editable after a
  client cycle change to weekly, bi-weekly or semi-annual. The editor's boundary
  fallback and prospective pricing validator share the client's calendar and
  anchors instead of using the line's stored frequency. Both select the default
  client calendar independently of invoice routing. Recorded containing windows
  keep their exclusive end; expired rolling windows continue from that end,
  including partial windows. A weekly December 1–6 window therefore gives a
  December 13 boundary for a December 10 edit. Stored service periods and billed
  history guards still take precedence, and contract cadence retains its own
  frequency. Regression coverage validates the actual resolved dates, rejects
  noncanonical dates, and exercises the existing line editor and scheduler.
- **A line that has already been invoiced can clear its own mismatch.** History
  protection keeps its ordinary terms locked, which also hid the resolution: the
  badge appeared with nothing to act on. The editor of such a line now offers the
  one choice that moves no money — confirm the rate is per client billing period,
  which stores the client's cycle — and sends only `billing_frequency` with the
  narrow invoice edit. Under client cadence the engine never reads that column, so
  nothing invoiced or scheduled changes and the save does not rebuild the line's
  service periods. Moving an invoiced line to the contract's own schedule would
  change how its future periods bill, so that choice is not offered and the editor
  says why; every write path (`updateContractLineInTransaction`, REST
  `update`/`updatePlan`, and the association action and model that take the whole
  mapping object) refuses a cadence-owner change on a line with billed or claimed
  history, however the request is shaped. An unchanged value is still not a change.
- Divergent client-cadence preset/template copies require an explicit choice:
  bill at the authored frequency on contract cadence, or bill the rate every
  client period. Contract-cadence source lines retain their authored schedule.
  Divergent weekly/bi-weekly intents are refused with the client's cycle and
  supported contract frequencies in the message.
- Choices are collected before any write. Quick Add retains its atomic
  `saveQuickAddContract` transaction; Add Lines collects all choices before copying.
  Approval is scoped to the destination and cycle and discarded when either
  changes, including switching away and back; the wizard-from-template step
  discards its per-line approvals the same way, so an answer given for a monthly
  client is never applied to a weekly one. The shared copy resolver preserves
  an explicit contract-cadence answer even when the client's cycle matches.
- The alternate `contractLineMappingActions.addContractLine` attachment path now
  applies the same copy decision before writing. The model uses the action's
  transaction, and the action returns typed choice-required/unsupported results.
  The attachment states no billing timing, so the line's stored timing is reused
  as a fallback: a legacy Hourly or Usage row holding `advance` still attaches
  and normalizes to the arrears timing the engine resolves for it, instead of
  being refused by a rule nothing on that path can answer.
- Both quote converters use the shared quote-to-contract builder from PR #4522,
  which calls `resolveConvertedRecurringLineCadence`. Supported divergent quoted
  frequencies use contract cadence at the quoted price; unsupported divergent
  frequencies fail before conversion. Mixed-cadence drafts remain resumable.
- The existing cycle-change preview includes the affected per-period line count
  and explains that rates do not scale. That count and its example amount come
  from the engine's live lines (assignment, contract and line active), so the
  confirmation never promises that a dormant fee will charge its full amount
  every new period. Expired assignments and ended lines are excluded at the
  change boundary (today for an immediate change); future-start coverage stays
  eligible. Assignment ends are inclusive and line ends are half-open, matching
  billing eligibility. The transaction refreshes only line frequencies matching the
  previous client cycle — across every client-cadence line, dormant ones
  included, so reactivating one never resurrects a stale cycle label; legacy
  mismatches are not rewritten. Because that preview now states contract
  amounts, both cadence-change previews
  (`previewClientCadenceChange`, `previewClientCadenceChangeAsync`) require an
  MSP principal with `billing:read` before accessing client data, then enforce
  the caller's client read scope. Portal billing permissions and client scope
  alone do not grant access to contract rates. A client a bundle hides reports
  no line count and no example rate.
- Mismatch chips and the billing-dashboard audit expose existing divergent lines.
  The audit is authorized per client, not just per tenant: the caller's client
  read scope is compiled into both the paged read and the total, so an MSP user a
  bundle narrows to a portfolio or a selected set of clients never receives
  another client's name, contract, rate or mismatch count from it. Dormant
  configuration is kept apart from current billing: the engine bills only through
  an active client assignment whose dates cover the invoice window, and neither
  deactivating an assignment nor dating one in the future touches the contract or
  line flags, so a listed line is checked against the shared live-line definition
  (assignment, header and line active, timing set) *and* the assignment/line date
  window. A dormant row — inactive, or starting next year, or ended — stays
  visible, says what it *would* bill, and asserts no amount.
- Portal labels, contract reports, the simulator and the **EE document-assist
  context** use the effective cadence. The LLM context stated the stored
  `contracts.billing_frequency`, so a quarterly contract-cadence line could read
  as monthly there while the corrected screens said quarterly; it now derives the
  cadence from the lines and says nothing about billing when they disagree.
  Bucket fallback periods handle every client cycle. Cycle names and prompts are
  localized.
- **Add from Presets validates every selected source before the first copy.** The
  preflight only looked at client-cadence presets, so a preset stored on the
  contract's own schedule at a weekly frequency — which the copy refuses, because
  that schedule materializes no periods for it — was met only after a valid
  preset beside it had been committed in its own transaction. One shared
  `resolveCopiedRecurringLineIntent` now answers for both cadence owners, so the
  batch is blocked with that message before anything is written, and a refusal
  that still happens refreshes the list rather than reporting a failure over a
  line that was added.
- **A prepaid block keeps its own schedule through resume.** A resumed draft
  settles on one contract-wide cadence owner (the client's as soon as any line
  follows it), and the block was rebuilt from that answer — moving a
  contract-anniversary block onto the client's schedule at the same frequency,
  which the monthly-total guard cannot see. The block now carries its own
  `cadence_owner` and `billing_frequency` through resume, through the editable
  wizard draft and back out in the submission, is resolved per line on save like
  every other line group, and is on the round-trip fidelity check as a `prepaid`
  entry, so a resume that would re-anchor it is refused instead. The wizard total
  and the draft projection read that per-block schedule too, so a quarterly
  contract-anniversary block in a client-cadence draft is no longer previewed or
  simulated as a monthly client-cadence one.
- **A prepaid block is part of the draft frequency question.** A resumed block
  stored on the client's schedule at another frequency is the same legacy
  mismatch the fixed lines have, and its editor offers no cadence or frequency
  control, so the save refused the draft with nothing the user could act on. The
  divergence prompt beside the cadence control now counts prepaid blocks, and
  both answers reach the submitted block fields: the contract's own schedule
  keeps the block's authored frequency, the client-period answer bills its fee
  every client period. A block already stored on the contract's own schedule is
  left out of the question, because that schedule honours its frequency.
- **The simulator names a billed period in the user's language.** A recurring
  charge's quantity is its service period, and the projection assembled it as
  English prose server-side; the presentation layer then recognised a complete
  period label only by finding "month" in it, so a weekly or bi-weekly client
  read "1 1 week" in a translated screen. The period now travels as structure
  (unit plus count) and the quantity column renders it through locale keys.
- **The wizard review step names the period it is about to bill.** Its fixed-line
  rate was labelled "Monthly Base Rate" whatever the cadence, so a quarterly
  client was told a 900.00 line is a monthly rate on the last screen before
  saving — the confusion this card exists to remove, on a surface only reachable
  now that non-monthly client cycles are authorable here. It reads "Recurring
  Base Rate" with the period beside it: the client's cycle under client cadence,
  the line's own frequency under contract cadence. The partial-first-period
  sentence (review step and the post-save confirmation) also names the client
  billing period it clips: "the billing period containing the start date
  (10/01 – 12/31) ends … covers 12/01 – 12/31 only", because an unnamed quarter
  whose coverage ends 12/31 reads as a plain month from a 12/01 start. The dates
  were already the engine's; only the wording was ambiguous.

## Deployment and API compatibility

On deploy, a client-cadence line whose stored frequency differs from its client's
cycle gets the mismatch badge and appears in the audit. **Its reported monthly
value changes; what the engine bills does not.** This includes non-monthly clients
whose lines retained the monthly default, so exposure may be common. For example,
a monthly-labelled 900.00 line on a quarterly client changes from 900.00 to 300.00
in monthly valuation. The diff in `contractMonthlyValue.ts` changes normalization
frequency only; pricing-schedule and discount rate resolution belong to another card.

**The short cadence spellings the engine bills are read as the cadence they
name.** `contract_lines.billing_frequency` is free text and the product stores
several spellings of one word: the contract-cadence materializer schedules
`annual` and `semiannually` beside `annually` and `semi-annually`, and the
wizard submits the short ones. The shared rule's `canonicalCadenceName` now
folds them — plus `semi-annual`, which the repo's other cadence vocabulary
(`cadenceVocabulary.ts`) already folded, so that a `semi-annual` intent is no
longer refused by a message naming *semi-annually* as the way out — so
contract-anniversary cadence keeps working exactly as before (this card's
Boundaries leave it alone) and an `annual` line on an `annually` client is no
longer read as a mismatch.

One consequence in reports: a **contract**-cadence line stored `annual` or
`semiannually` was normalized to monthly — its full yearly amount counted as one
month's revenue — and is now divided by 12 or 6, matching the single invoice the
engine raises per period. This applies to **all three** readers, which now share
one spelling fold: the MRR dashboard and contract overview
(`contractMonthlyValue.ts`), and the two registered contract reports
`contracts.revenue` ("Total Monthly Revenue") and `contracts.expiration`
("expiring contracts revenue"). Those two aggregate in SQL and previously folded
spellings by hand (`'_'`→`'-'` only), which left `annual` and `semiannually` at
their full rate; they would otherwise have reported 12x/6x the monthly value this
card gives the same row elsewhere. Both the SQL fold and the mismatch-audit fold
are now generated from the single alias table (`canonicalCadenceSql`), so a
spelling folded in JS but not in SQL cannot drift back.

**Bucket periods of a preserved mismatch follow the client's cycle.** When no
materialized service period matches, the bucket service derived the usage window —
and the period it looks back to for rollover — from the line's stored frequency. For
a client-cadence line whose stored frequency differs from its client's cycle (the
rows this card deliberately preserves) that meant quarterly bucket windows and a
quarterly rollover lookup while the engine, the screens and the simulator used the
client's month. It now uses the same shared effective-cadence resolution as every
other reader: the client's cycle under client cadence, the line's own frequency
under contract cadence, unchanged there.

**No existing bucket usage record moves.** `bucket_usage` is unique on
(tenant, bucket_id, period_start), and a bucket on such a line already recorded
minutes on the window its stored frequency produced, so recomputing the window
over those rows would either collide on insert — aborting the time entry save
that reconciles the draw — or open a second record across days already counted.
A recorded window covering the date is therefore reused exactly as it stands, and
while any recorded row still overlaps the cycle's window the bucket keeps
recording on its established window; the client's cycle applies from the first
window that collides with nothing. Buckets with no history use the client's cycle
immediately. No usage is rewritten and no migration runs.

This protection also survives confirming a mismatch as the client's cycle and
materializing service periods. Recorded dates remain authoritative after the old
frequency label is gone. If the client period overlaps earlier usage without
covering the entry date, the service continues the cadence evidenced by those
recorded boundaries, retaining rollover on that cadence. It refuses a new window
that would overlap recorded usage or whose historical cadence cannot be resolved.

**Preserved bucket allowances settle once, when their recorded window ends.**
The invoice reader selects allowance rows whose inclusive end falls inside the
selected service period's half-open boundaries. A January–March usage row thus
settles in the March service period, including overage recorded in February;
January and February do not bill that still-open allowance. The original usage
dates and full allowance remain intact, and the March recurring record carries
the invoice link. This avoids both dropping a quarterly row from every monthly
invoice and charging its cumulative overage on every overlap. In the reverse
transition, monthly allowances inside a quarterly service period settle
independently, without pooling their unused allowances. April's rollover first
uses the usual previous-period lookup, then accepts a recorded allowance ending
March 31 even when it began January 1. A 2,400-minute quarter with 900 minutes used
carries 1,500 minutes into April; prior rollover does not compound, and the
fallback never carries allowance across an unrecorded gap. No stored usage or
fixed-line amount changes.

The bucket review corrections pass 108 tests across the focused bucket-period,
engine bucket-timing, pure compute and charge-resolution suites. The engine
regression evaluates the database reader's actual predicates across six monthly
windows, with and without persisted timing, and asserts one 300.00 overage charge
for a quarter with 2,700 used minutes and a 60.00/hour overage rate. April boundary
tests cover materialized and fallback periods, pool/tenant isolation, and the
resulting 100-minute overage after a 4,000-minute draw against 3,900 available.
Billing TypeScript checking also passes (`tsc --noEmit --incremental false`).

**The overview authorizes the owning client before reading billing details.**
`billing:read` alone does not grant access to every client. An out-of-scope MSP
caller receives a permission error before contract lines, the client cycle or the
billing trace are loaded. Authorized client and template overviews retain their
existing behavior.

Review-fix validation: 141 tests passed across eight focused suites covering
bucket periods and updates, time-entry error transport, overview permissions,
audit authorization, cadence wiring and legacy line edits. The bucket regression
first reproduced five failures, then passed with both stored and confirmed
frequencies, including January–March draws and materialized periods. Shared and
billing TypeScript checks passed. No browser walkthrough or database writes were
needed for these service/action fixes.

**The REST contract-line API now rejects (400) a requested `billing_frequency`
that diverges from the client's cycle under client cadence. Previously that value
was accepted and silently ignored by the engine.** Unrelated updates to existing
divergent lines, including bodies repeating stored cadence/frequency, are unaffected.
Switching to client cadence with an unresolved divergent frequency is also refused.

**A requested `cadence_owner` change on a contract line with billed or claimed
history now answers 409 with code `PROTECTED_CONTRACT_LINE_CADENCE_LOCKED`.** The
cadence owner decides where the line's service periods come from, so changing it
on an invoiced line re-shapes the windows it bills — which the existing
protected-history rule exists to prevent, and which was not enforced for this
column before. A body that repeats the stored cadence owner, or that confirms the
client's cycle as the line's `billing_frequency`, still succeeds.

**`POST /api/v1/contracts` with `lines` now honours each line's
`divergent_frequency_resolution`.** The schema accepted it and the standalone
attach route forwarded it, but create-with-lines dropped it, so a monthly client
with a quarterly client-cadence template line was answered "choice required" even
when the request stated a choice. Omitting it on a divergent line is still a 400
describing both options, and nothing is written.

**`POST /api/v1/client-contract-lines` still answers 409 for a duplicate clone of
the same template line, including a divergent one.** Its duplicate guard compares
the cadence columns the clone will write, which for a `client-period` resolution
is the client's cycle rather than the template's authored frequency; comparing the
template's own value would have matched nothing and let a second identical clone
through. The copy's cadence is therefore resolved before the guard runs, so an
unresolved divergent copy is still the 400 below and nothing is written either way.

**The generic `POST /api/v1/contract-lines` and its bulk variant keep main's
request shape: no `contract_id`, so they still author a line that belongs to no
contract.** An earlier round of this card accepted a destination there, which
turned the generic create into a writer onto any contract in the tenant without
the billing-create permission and client-scope checks the `/contracts` routes
make and without materializing the new line's service periods. A line with no
contract has no owning client and no cycle to diverge from, so nothing is lost:
the rule runs where a line reaches a client-owned contract — the copy, template
and assignment routes, and the attach check for an ownerless copy.
Copy/template/assignment routes accept
`divergent_frequency_resolution: 'contract-cadence' | 'client-period'`; an unresolved
divergent copy returns 400 describing the choices before writing. Ownerless legacy
`plan_templates` copies are checked when attached to a client-owned contract.
The REST `copyPlan` route retains the source contract and active state, so it
now synchronizes the new line's recurring service periods in the copy transaction
after copying its services and configuration. Both frequency resolutions create
persisted invoice schedules; a scheduling failure rolls back the copied line.

Focused review validation: 124 tests passed across nine suites, including 20
database cases on the card's `server_mc12` clone. Copy tests assert persisted
quarterly/monthly periods, client-window materialization coverage, unchanged
source identity, rollback on period-write failure, and no writes without a
frequency choice. Rate-impact cases cover expired assignments, ended lines,
inclusive assignment ends, exclusive line ends, and future starts. All fixture
transactions were rolled back; no test tenants remain.
Server typechecking passed with a 16 GB Node heap, and `git diff --check` passed.

REST write paths that author a contract-cadence frequency the contract schedule
cannot materialize (weekly, bi-weekly) now answer 400 with code
`CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` (`error.details.contractCadenceSupported`
is `false`, and `error.details.resolutions` lists only `client-period`) and the
supported frequencies in the message. The same refusal now also covers a
copy/from-template request whose SOURCE line bills on the contract's own
schedule at such a frequency. Previously such a body was accepted and left the line with no service
periods. A request that does not touch `billing_frequency` or `cadence_owner` is
unaffected, so an existing line in that state stays editable.

OpenAPI JSON/YAML variants and both MCP/chat registries are regenerated and
committed. This round's regeneration removes the `contract_id` property from
`ContractLineBody` and the create/bulk-create refusal and 404 descriptions that
only applied to it; `UpdateContractLineBody` is derived from `ContractLineBody`
again, exactly as on main. The remaining REST surface is unchanged from the
earlier rounds: the refusals are validation results on existing fields, carried
by the shared error envelope that already derives its status from the thrown
error.

The following read-only query is supplied for operator review, not executed here.
Production exposure sizing (with the operator's tenant exclusions) and any customer
credits or rate corrections require separate operator approval.

```sql
SELECT cl.tenant, count(*) AS mismatched_lines, count(DISTINCT ct.owner_client_id) AS clients
FROM contract_lines cl
JOIN contracts ct ON ct.tenant = cl.tenant AND ct.contract_id = cl.contract_id
JOIN clients cli ON cli.tenant = ct.tenant AND cli.client_id = ct.owner_client_id
WHERE cl.cadence_owner = 'client'
  AND replace(lower(trim(cl.billing_frequency)), 'semi_annually', 'semi-annually')
   <> replace(lower(trim(cli.billing_cycle)), 'semi_annually', 'semi-annually')
GROUP BY cl.tenant
ORDER BY mismatched_lines DESC;
```

## Known gaps and follow-up

The REST client update (`ClientService.update`), service-request account mapping
(`accountDestinationProvider`) and client merge remain outside
`applyClientCadenceChange`, as directed by the operator. They do not receive this
card's period regeneration or selective frequency refresh. Quick Add and Add Lines
require a resolved client cycle before saving, because the divergent-frequency
choice is settled before the first write; a failed or billing-redacted lookup
keeps submission blocked, and both dialogs now say so on the screen (a subject
holding `billing:create` without `billing:read` gets the client row with its
billing columns stripped, so the cycle reads as null).

The previously observed wizard contracts-list refresh failure remains unattributed;
this PR does not claim to fix it.

One change in `packages/billing/src/models/contractLineMapping.ts` is outside the
cadence rule and is kept deliberately: detaching a line clears `custom_rate`, and
`contract_lines_rate_provenance_rate_check` requires `rate_provenance = 'inherited'`
for a cleared rate, so the detach also clears provenance. This card routes the
matching attach (`addContractLine`) through the authoring policy; without the
provenance clear the attach/detach round trip this card changed raises PostgreSQL
23514 for any priced preset line, which is why it is not split out.

[Option 2 follow-up](PRD.md) documents multiple-client-cycle service periods,
single invoice-window assignment, canonical timing selection, rollout parity,
gap repair, billed-through readers, anchors and cycle-change fallback rules.

## Validation

Latest REST scheduling correction: `ContractLineService.update` and `updatePlan`
now synchronize recurring service periods and prepaid block issuances in the same
transaction when cadence, timing, contract frequency or line dates change.
Standalone template attachment and assignment cloning materialize the new live
line before returning. Rate-only edits, repeated legacy values and confirmation
of the client-period frequency label leave existing periods untouched. The
create-with-lines path retains its existing whole-contract synchronization.

The focused checks pass: **98 tests across 17 suites**, including 11 new real-DB
cases in `contractLineService.recurringPeriods.db.test.ts` against the slot's
`server_mc12` clone. They establish monthly-row retirement, quarterly period
creation and 300.00 MRR for the 900.00 quarterly line, both copy resolutions on
both copy routes, unchanged periods for unrelated edits and label confirmation,
rollback on period-write failure, and no writes without a required copy choice.
All DB fixtures roll back. Server TypeScript and `git diff --check` pass. No schema
changed, so generated API artifacts did not need regeneration. No browser run,
production access, external resource creation, push or CI monitoring this round.


Latest merge-repair round (2026-12-02): removed committed conflict markers from
the Hourly wizard step and draft-resume fixture, preserving both per-line/prepaid
cadence handling and main's hourly minimum/rounding behavior. Supplied the
destination-cycle query fixture in main's new REST hourly-copy test. Eighteen
focused suites pass, as do billing's application and tooling-test typechecks.
The review rate-label and first-invoice-copy suites were explicitly run through
the server configuration, which includes those colocated tests.

Git metadata writes are sandbox-blocked, so these verified repairs await a host
commit. Fetched main `de456807e7` has two additional, non-overlapping commits to
merge from the host; the existing merges remain intact. See
[the current handoff](INTEGRATION.md). The slot's sign-in account
`hatter@wonderland.com` already has MSP Admin access (confirmed read-only);
no database write, browser walkthrough, external resource or push this round.

Latest round: the browser check's one reported regression, in the wizard's last
two screens.

- The review step's fixed-line rate label was the hardcoded
  `wizardReview.fixed.monthlyBaseRate`; it is now `wizardReview.fixed.baseRate`
  with the effective period beside the amount (client cycle under client
  cadence, line frequency under contract cadence), in all nine locales plus the
  regenerated pseudo-locales. Four cases in
  `ReviewContractStep.baseRateCadence.test.tsx` cover a quarterly client, an
  unknown cycle, contract cadence and a per-line frequency.
- The partial-first-period sentence was checked against the engine before it was
  reworded: for a 2026-12-01 start on a quarterly client, `resolveFirstInvoiceDate`
  returns invoice 2027-01-01 covering 2026-12-01 – 2026-12-31 inside the
  2026-10-01 – 2026-12-31 quarter, which is correct — the sentence simply never
  named that quarter, so the clipped coverage read as a +1-month calculation. The
  result now carries `schedulePeriodEndInclusive` and the copy names the period;
  two cases pin the quarterly dates (`firstInvoiceDate.test.ts`,
  `FirstInvoiceNotice.test.tsx`). No date math changed.

Round before that: the two reported findings, each fixed where the behaviour is
owned.

- A cadence refusal reached the browser as `[object Object]`. The refusal's
  interpolation carries cadence names as `{ messageKey, defaultValue }` labels so
  no locale embeds a stored token. `localizeActionError` resolved them for the
  message but left the nested shape on `messageParams`, and several screens
  re-translate a returned payload with `t(messageKey, { ...messageParams })` —
  `ContractLines.tsx`, `BoardsSettings`, `CategoriesSettings` — where i18next
  interpolates whatever it is handed. Reachable by saving a flagged line whose
  client cycle changed under the open editor. Fixed at the boundary that already
  does the resolving: the resolved scalars now go back onto the payload, so
  nothing downstream has to know the nested shape exists. Still idempotent (a
  scalar resolves to itself) and still English outside a request scope. Two
  cases pin it, one re-rendering the real German payload the way the browser
  does.
- Both preset dialogs disabled Save with no reason when the client's billing
  cycle could not be read. Keeping Save shut is the operator's instruction — the
  divergent-frequency choice is settled before the first write — but
  `projectClientForSubject` strips `billing_cycle` for a subject without
  `billing:read`, so a role with `billing:create` alone met a permanently greyed
  button and no sentence. One shared notice now states the cause and the way out
  in all nine locales; it is not shown while the lookup is still outstanding.
  Four UI cases cover both dialogs, the loading state and the readable-cycle
  case, plus a German case against the real resource file.

Earlier round: the two suites this branch had turned red, both now green on a
freshly migrated database (**35 tests**, up one from the 34 the base passed).

- `server/src/test/integration/contractWizard.integration.test.ts` (PR-gating,
  in `tier1.manifest.json`) submitted `cadence_owner: 'contract'` with
  `billing_frequency: 'annual'` for a monthly client and was refused — by a
  message that listed "annual" among the frequencies it supports. The canonical
  set is `annually` and `canonicalCadenceName` folded only `semi_annually`, so
  the live short spelling never canonicalized. It now folds the spellings the
  engine itself bills (`annual`, `semiannually`, plus `bi_weekly`, which
  `canonicalRecurringFrequency` already read that way), restoring
  contract-anniversary cadence untouched. 25/25, and four fast-lane cases pin
  the spellings, the no-longer-false mismatch, and the still-refused `weekly`.
- `server/src/test/infrastructure/billing/invoices/contractRecurringValueReporting.test.ts`
  — the canonical valuation suite — asserted that a quarterly 30000 bundle line
  normalizes to 10000 a month, on a fixture that omits `cadence_owner` and so
  takes the column default `client`. That is the valuation this card changes.
  The existing case now states the contract cadence it was really about (and
  still asserts 10000), and a new case covers the client-cadence line the card
  is for: 30000 every month on a monthly client, explicitly not a third of it.
  10/10.

Copy: both refusal sentences named the frequency with an indefinite article
("A annual frequency…", "a annually frequency…") while interpolating a
localized cadence label, where no single article fits. English now uses the
definite article in the two shared strings, the two `msp/contracts` keys, the
two `msp/contract-lines` keys and the component defaults; the other eight
locales already phrase it without one. Pseudo-locales regenerated;
`validate-translations` (10 locales), `audit-all` (8 locales) and the 81
glossary/audit/parity tests pass, and `artifact-drift` reports only these four
regenerated pseudo-locale files.

Also re-run in that round: 32 cadence and frequency suites in
`packages/billing` (329 tests), the shared cadence and quote-to-contract suites
(80 tests), the server policy and REST cadence unit suites (50 tests), the
reporting revenue and auth localization suites, the clients recurring-compat
suite, and the card's own reproduction `billingFrequencyClientCadence.db.test.ts`
(5/5, unchanged numbers). `shared`, `packages/billing` and `server` TypeScript
compile clean.

Round before that: the reporting revenue test this branch adds
(`packages/reporting/src/lib/reports/definitions/contracts/monthlyRevenue.test.ts`)
imported `node:sqlite` statically, which the affected-typecheck lane fails
(TS2307) because the repo pins `@types/node@20`, with no typings for that
builtin. It now reaches the module through the repo's own runtime seam —
`process.getBuiltinModule('node:sqlite')`, as `packages/migration-sdk/src/sqlite.ts`
does — behind a local handle type. Test-only; no product behaviour changed.
`nx run @alga-psa/reporting:typecheck` is clean and the reporting suite passes
(21 files, 180 tests).

Round before that: the branch did not compile in `sebastian-ee`, the one project
typechecked with `strictNullChecks` off, which the affected-typecheck lane
covers. Both errors came from widening `ActionMessageParams` to carry a
`{ messageKey, defaultValue }` label, and no product behaviour changed.

- `localizeActionError.ts` flattened those labels behind
  `typeof value === 'object' && value !== null`, which does not narrow the
  *else* branch without `strictNullChecks` (TS2322). It now uses an exported
  type predicate, `isActionMessageParamTranslation` — the repo's established
  pattern for this. Isolated both forms to confirm the predicate is what fixes
  it, and added a unit case pinning the literal-vs-label split.
- `simulationRefusal.ts` typed its params as `ActionMessageParams` but passes
  them to `CodedError`, which is literal-only (TS2345). Those params become a
  diagnostic's `message_params`, which the simulator UI feeds to `t()` with no
  nested translation pass, so a label object would render *as an object*. It now
  takes the diagnostic's own param type, which is the honest signature and
  closes that hole by type rather than by convention — `CodedError` stays
  literal-only, and the card's own refusals reach `t()` through
  `localizeActionError`, which does flatten labels.

`npx tsc --noEmit` is clean in `ee/server` (which compiles all three files via
path mapping), `packages/{ui,auth,billing,clients}` and `shared`.

Also in that round: `ContractCreatedConfirmation.test.tsx`, whose assertions this
card rewrites, was missing from the billing package's include allow-list, so no
lane ran them. Added (4 tests, passing as written).

Round before that: the two reported findings were fixed, each with a test that
fails without its fix. (1) The corrected bucket cadence could
not be applied over usage already recorded on the stored frequency's window: for
a quarterly-on-monthly line with a January–March usage record, a January entry
recomputed January 1–31 and tried to insert it against the same `period_start`,
which the unique key refuses — and `drawAdjustments` reaches that insert during
time-entry reconciliation, whose errors abort the save; later months instead
opened fresh records over days already counted. A bucket now keeps the window its
minutes are recorded on (reusing a recorded window that covers the date, and
staying on its established window while any recorded row overlaps the cycle's
window), and moves to the client's cycle at the first window that collides with
nothing. (2) Quick add described the client's schedule for a divergent preset the
operator had just sent to the contract's own schedule, because it classified
selections by stored cadence owner; the notice and both counts now come from the
resolved selection, through a shared non-throwing resolver that is tested to agree
with the copy's own answer. **312 tests across 23 focused suites pass** — the
bucket period/rollover suites (3 new window-identity cases), the quick-add dialog
suites (3 new notice cases), the cadence domain and wiring guards, the preset,
audit, template-line and contract-header suites, the shared billing-trace suite
and the scheduling change-request suite. Billing and shared TypeScript compile.
No new browser walkthrough, database, container, production query or CI polling.

Previous round: the three reported findings were fixed, each with a test that fails
without its fix, and the [full sweep of writers, readers and editors](SCRATCHPAD.md)
is recorded. (1) An invoiced line can now clear its own mismatch by confirming the
client period, and no write path lets a billed line change cadence owner. (2)
`POST /contracts` with lines forwards each line's `divergent_frequency_resolution`.
(3) The bucket period and rollover lookup take the shared effective cadence, so a
preserved quarterly-on-monthly line gets monthly windows and finds last month's
record while a contract-cadence quarterly line is unchanged. **The non-DB suites of
the whole `packages/billing` (565 files, 3855 tests), of `shared` (261 files, 2239
tests), of `packages/client-portal` (98 files, 597 tests) and of `server`'s
`src/test/unit/api` + `src/test/unit/billing` (560 files, 3910 tests) pass**, as do
the reporting monthly-revenue, bucket-service, scheduling change-request and
service-period contract suites. Two failures in that server sweep are pre-existing
and unrelated (`microsoftEmailSetupCallback` structured-logging assertions, which
fail identically with this branch's changes stashed); four `.db.test.ts` suites in
it need a database this round did not provision. All five i18n gates pass with the
two new keys translated in the nine real locales and the pseudo-locales
regenerated. Billing, shared and server TypeScript compile. No new browser
walkthrough, database, container, production query or CI polling.

Earlier review-correction round: the two reported findings were fixed and nothing
else changed. (1) The Hourly step's Alternate Billing Frequency control is
offered when Prepaid Block lines exist, but it wrote only the group field and the
Hourly services, while the save resolves each block entry against its OWN
frequency first — so a quarterly contract-cadence block read "same as contract"
there and still saved quarterly when Monthly was picked. The control now reads
and writes the block entries as well, through the same shared helper the Hourly
and Usage lines use. (2) The mismatch audit judged "billing today" from the
active flags alone, so an active assignment starting in 2030 (or one that ended)
was reported as charging its full amount; the shared live-line check is now
ANDed with the assignment and line date window the engine loads a line through
(`whereRecurringLineWindowCovers`: `cc.start_date <= today`,
`cc.end_date >= today`, the authored line bounds narrowing it, the line end
half-open). The mismatch row itself is unchanged and still listed, with no
asserted amount and the dormant wording, whose copy now names the date case in
all nine locales. **324 tests across 32 focused suites** — the prepaid resume and
alternate-frequency suites (each with a new case that fails without the fix), the
audit query, authorization and UI suites, the shared live-line predicate suite
(real compiled SQL), the cadence wiring guards, the prepaid draft/panel/dialog
and cadence-field suites, the wizard resume, submission and review-total suites,
the preset frequency suites and the contract-line window suite. The non-DB suites
of the whole `packages/billing` (565 files, 3839 tests), of `shared` (261 files,
2239 tests) and the five EE simulator suites touched by this branch (67 tests)
also pass; that sweep found one stale wiring assertion from an earlier round of
this branch (`contractLineMappingRecurringTiming`, where `billing_frequency`
joined the stored-fallback read) and it is corrected here. Billing and shared
TypeScript compile, all five i18n gates pass with the pseudo-locales
regenerated, and `git diff --check` is clean. No guarded DB suite, browser flow,
artifact regeneration, production query, container, full-repository run or CI
polling this round.

The round before it: the three reported findings are fixed and no
other behavior changed. (1) The derived billed cadence counted inactive lines,
so an active monthly line beside a disabled quarterly one displayed "Mixed" on
the contract header and in the client-contracts list, and the document-assist
reader had the same omission; all three aggregates now count the lines the
engine's eligibility rule keeps, and the summary reports the billed counts apart
from the contract's configuration line count. (2) The cycle-change confirmation
counted every client-cadence line the client owned — inactive lines and lines on
deactivated contracts included — while telling the MSP each would now bill its
full amount every new period, and could offer a dormant fee as the example; the
impact calculation reads the shared live-line definition
(`whereLiveClientCadenceRecurringLine`) the materializer and the engine use,
while the frequency re-label keeps its deliberately unfiltered list. (3)
Attaching a line passed the stored billing timing as an explicit request, so a
legacy Hourly or Usage row holding `advance` was refused by a rule the
attachment has no argument to answer; it is passed as the stored fallback now,
exactly as the preset copy does, and normalizes to arrears. **222 tests passed
across 22 focused suites**: the attachment action/model suite (with a new legacy
advance-timing case that fails without the fix), the cycle-change impact suite
(with a new case asserting the live-line predicate and the DISTINCT that stops a
twice-assigned contract counting twice), the document-assist cadence suite (with
a new disabled-line case), the cadence wiring guards, the cadence domain rules,
the contract model and assignment-first suites, the header billed-cadence and
i18n suites, the contract-detail feature-flag, unsaved-changes, tab-switch and
billing-timing summary suites, the contract lifecycle behavior suite, the audit
query and authorization suites, the resync wiring suite, and the client billing
schedule UI, `billingCycleActions`, `updateClientBillingSchedule` and
default-contract parity suites. Billing
TypeScript compiles, the server typecheck reports nothing on the changed files
and `git diff --check` is clean. No guarded DB suite, browser flow, artifact
regeneration, production query, container, full-suite run or CI polling this
round.

Previous review-correction round: the two reported findings are fixed. The
template-wizard snapshot took its client id from the caller and read
`clients.billing_cycle` under tenant isolation alone, so a user restricted to
selected clients could ask for another client's schedule; it now reads the cycle
through `readScopedClientBillingCycle` — the same client-read-scope lookup the
draft resume uses — so a client outside the caller's scope reads as no cycle.
That also retires this export's entry in the read-authorization coverage pin
list, which now asserts statically that the action reaches an authorization
entry point. Second, the custom-line dialog stays mounted between openings and
its new cadence state was missing from `resetForm`, so a line authored on the
contract's own schedule left the next new line on contract anniversary with the
reset monthly frequency; the reset now returns the cadence to the client's
schedule with everything else. **54 tests passed across 11 focused suites**: the
read-authorization coverage contract (all five cases, with the pin deleted), the
custom-line dialog semantics suite including a new close-and-reopen case that
fails without the reset and asserts the saved `cadence_owner`, the wiring guards
including a new assertion for the scoped template lookup, the wizard resume and
template round-trip action suites, the template-error and bucket-pool wizard
suites, the custom-dialog rate-input and prepaid-block suites, and the
decoupling checklist. Billing TypeScript compiles, the server typecheck reports
nothing on the changed files, and `git diff --check` is clean. The DB-backed
`contractWizardTemplateClientCadenceFrequency.integration.test.ts` (which
asserts the template view's `client_billing_cycle`) was not re-run: its seeded
tenant publishes no bundle assignment, so `createClientScopeContext` returns the
unnarrowed context and the lookup is the same read it was. No browser
walkthrough, production query, container, full-suite run or CI poll this round.

Round before that: the three reported findings are addressed.
The two linked REST findings are fixed by taking the destination back out: the
generic create and bulk create return to main's request shape, so the missing
billing-permission and client-scope checks and the unmaterialized service
periods are no longer reachable through them, and the now-unused owner-cycle
lookup for a requested `contract_id` is gone. The third finding was confirmed by
reading the resume, submission and policy paths and is fixed by giving prepaid
blocks a place in the draft frequency question; its two answers are applied to
the submitted block fields by the same two helpers the other line kinds use (one
of which moved beside its counterpart in `draftLineFrequency.ts` so both answers
are testable). No new user-visible string was needed — the prompt's copy already
speaks of "lines". **75 tests passed across 18 focused suites**: the REST
contract-line cadence suite (now asserting that a `contract_id` in a create or
bulk body is neither validated through nor written), the client-owned mutation,
cadence-owner schema, billing-timing and prepaid-block schema suites, the wizard
resume round trip with its four new prepaid divergence cases, the authoring and
localization UI suites, and the wiring guards. OpenAPI (all six variants) and
both registries regenerated; billing TypeScript compiles and the server
typecheck reports nothing on the changed files. No DB-backed suite, browser
check, production query, container or CI poll this round.

Before it: the three reported findings are fixed and
covered — the resumed prepaid block's own schedule dropped by the wizard's
draft/submission conversion, the draft projection supplying the contract-wide
schedule for a block instead of the block's own, and the new weekly period
labels arriving malformed ("1 1 week") and in English inside a translated
screen. **169 tests passed across 24 focused suites**: the prepaid draft
helpers, the new wizard resume round trip (editable state, submission and the
per-entry save policy), the resume action suite, the recurring-shape
projection, the wizard review total, and all 19 EE contract-simulator suites
including the new period-quantity suite (label assembly plus the quantity
column rendered in English and German). Translations validate across all ten
locales with the untranslated-UI audit and the 38 glossary/template-parity
tests green; the four new `quantityPeriod` keys are translated in all eight
languages and the pseudo-locales are regenerated. Billing TypeScript compiles.
One pre-existing local-only failure was removed on the way: the weekly and
bi-weekly client-cadence window assignments used a date-only anchor reference
date, which `parseISO` reads as local midnight, so they only passed under
`TZ=UTC`; the fixture now uses the UTC-midnight shape the loader produces. No
DB-backed suite, browser check, production query or CI poll was run this round.

And before that: the four reported findings (unauthorized audit
scope, the obsolete document-assist frequency, the unpreflighted contract-cadence
preset, and the prepaid block re-anchored on resume) are fixed and covered, and
the reported red assertions are reconciled with the implementation they describe.
**439 tests passed across 48 focused suites** — the cadence domain rules
(including the new copy preflight parity against the server refusal), the audit
authorization and query suites, the new preset-refusal and document-assist
suites, the recurring-shape projection, the resume action suite, the wiring
guards, the authoring and localization UI suites, and the REST contract-line
cadence suites. The two assertions the review reported red
(`contractWizardCadenceOwner.wiring` T106/T231 and
`templateCadenceOwnerRoundTrip.actions` T120) now assert what the card
implements: the per-line-group policy variables that write the cadence columns,
and the per-service frequency that replaced the flattened contract-wide field.
Two further assertions of the same kind were reconciled with it — the hourly
resume case (two hourly lines on different frequencies now round-trip instead of
being refused) and `recurrenceStorageModel` T246 (`billing_frequency` joined the
stored-fallback read). The two guarded DB suites that cover the changed prepaid
and engine paths were run against a disposable migrated database
(`prepaidBlockWizardSubmission.db`, `billingFrequencyClientCadence.db`: 14 tests
passing); that database and its schema template were dropped afterwards.
`server/src/test/infrastructure/billing/quotes/quoteConversion.test.ts` was not
run: it expects its own Postgres on port 5472, which this environment does not
provide, and this round changes nothing on the conversion path. Billing and
server TypeScript compile and `git diff --check` is clean. No locale file changed
this round. No new browser walkthrough, production query, container, full-suite
run or CI polling was performed.

Earlier review-correction round: the two correctness findings then reported were
fixed and covered (**111 tests across 4 focused suites**: cadence domain rules
including the unsupported-contract-cadence refusal and the effective-contract-cadence
derivation; the authoring UI including the blocked line-editor save; the wiring
guards; and the header-stat rendering suite).
Translations validate across all ten locales with the glossary gate green, and
shared, billing, clients and server TypeScript all compile.

Earlier rounds' coverage stands: attachment action/model refusals and both
resolutions, approval invalidation through the hook and the real Quick Add
dialog, copy decisions, atomic Quick Add, REST legacy editability, the
`saveContractLineEdit` public-action tests, quote-builder rates and cadence,
reporting, portal displays, bucket periods, cycle confirmation and the EE
simulator.

Earlier slot reproduction and DB evidence are retained: six monthly windows each
charged 900.00 for the quarterly fixed line and 12,000.00 for the annual line; MRR
agreed with each full monthly charge. Earlier headless browser evidence showed
900.00 in successive monthly previews. No new browser walkthrough, database,
container, production query, full-suite run or CI polling was performed this round.

## Main integration

The earlier five merges were committed as real two-parent merges: `06127ad4bf`
(`f569cd1bda` + pinned main `7ead18eb06`), `012e32ba7f`
(`06127ad4bf` + `6c7799c049`), `9955675204` (`a7d82d2f49` +
`4074d85bf4`), `d0d1bd284e` (`23fac2f3a3` + `402bad55ed`) and `773b8f8a04`
(`5373ce67ba` + `1cd8ba358e`). Main's per-line pricing, atomic Quick Add and
the shared quote-to-contract builder survive alongside the cadence policy.

The fifth merge takes the branch level with `1cd8ba358e`, 34 commits on, and
is the first one through this card's own area: PR #4582 (contract MRR pricing
schedules) rebuilt the monthly valuation around per-assignment discount
charges. The cadence normalization moved with it — the monthly amount and both
line-scoped discount reductions now normalize by `effectiveFrequency(line)`
rather than the stored `billing_frequency` — so a client-cadence line is still
valued at what the engine bills, now also when a discount or a pricing
schedule applies to it. Rate resolution itself stays card f5a2b52d's. Four
further conflicts were unions of independent test cases and client-scope
mocks (main's resume path now calls `clientScope.permits`). The generated
OpenAPI and MCP/chat registry artifacts were re-derived and match the
auto-merge exactly.

The fourth merge takes the branch level with `402bad55ed`, 161 commits past
the previous base. Git reported no conflicted path, and the branch's own
diff against main is the same 253 files before and after it — no main-owned
file leaked in and none of this card's files was dropped. Main's new work is
tickets, ITIL priority and SLA; of its 454 changed paths the only ones this
card also touches are the eight generated OpenAPI and MCP/chat registry
artifacts plus the read-coverage pin list. The generators were re-run and
produce output byte-identical to the auto-merge (CE 1262 routes / 895 registry
entries, EE 1306 / 894), and `readAuthorizationCoverage.contract` passes on
the merged pin list. None of main's new commits adds a writer of
`billing_frequency` or `cadence_owner`, so the policy still covers every
authoring door. See [the merge record](INTEGRATION.md) for the ancestry and
scope checks. No push, production access or new external resources in this
round.


## Backdated bucket history and localization review (2026-12-02)

Recovered bucket anchors now work in both directions. Calendar-month offsets
and anchor-derived boundaries keep January 15 in January when February's
allowance already exists inside the client's quarter. The same calculation
handles quarterly, semi-annual and annual history, including month-end and
leap-day anchors. A recovered window must contain the requested usage date;
recorded boundaries and the overlap refusal remain protected.

The history-conflict error now carries one shared translation key through both
time-entry and usage action boundaries. All supported language resources and
both generated pseudo-locales contain its translation.

Validation: the seven new period cases first reproduced six failures in the
old helper (the forward case passed). After the fix, **155 distinct tests in
seven focused suites passed**, covering bucket periods, bucket draws, engine
settlement, charge computation, both action paths and real translation resources
for every supported locale. Billing TypeScript checking passed; translation
validation reported zero errors or warnings; `git diff --check` passed. No schema
changed, so OpenAPI and MCP artifacts did not need regeneration. Earlier invoice
and browser evidence is retained; no database or browser was used this round.

Historical handoff: fetch and staging were denied in that round at
`FETCH_HEAD` and `index.lock`. Those fixes are now committed and the blocker is
resolved; the current integration and validation are recorded below.


## Off-anchor bucket fallback repair and integration (2026-12-03)

A weekly Monday client with an assignment starting Wednesday December 2 could
put December 6 and 7 usage into one December 2–8 allowance when recurring periods
were absent. Two 60-minute entries against a 60-minute allowance then created
60 minutes of incorrect overage. New client-cadence fallback windows now use the
actual client billing window, or the canonical client-anchor calculation
(`getBillingPeriodForDate`), instead of the assignment anchor. The weekly windows
are November 30–December 6 and December 7–13: each reconciles 60 used minutes
against its own 60-minute allowance, with zero overage. Bi-weekly parity follows
the client's reference date too. Missing schedule settings use the canonical
calendar/rolling defaults; a missing client fails without creating usage.

Existing recorded bucket history remains unchanged, separately from calculating
new windows. Regressions cover both December 6/7 boundaries, reconciliation,
subsequent materialization (including a clipped first service period), preserved
old off-anchor history, absent settings, persisted client windows, and unchanged
contract-cadence anchors. Both boundary regressions were first verified to fail
with the pre-repair implementation.

Merged all 60 missing upstream commits through `6f86e6f250` in two-parent merge
`083f568613`. The card's 294-path diff is unchanged by integration; current main
is an ancestor. The stale Git-metadata blocker is resolved. Main's pricing,
atomic Quick Add, shared quote builder and cadence approvals remain intact.
No API schema inputs changed, so artifacts did not need regeneration.

Final validation: **249 tests passed**, with **20 suites fully passing**; one
additional authorization-coverage suite passed 4 tests and failed 1. That failure
reproduces with the original bucket code from the merge commit: the same 15
unpinned entries and stale `contractActions.getContractOverview` pin. It is not
claimed as green. Shared and billing application TypeScript checks passed, as
did whitespace checks. [INTEGRATION.md](INTEGRATION.md) records the suite scope
and baseline comparison. No new browser walkthrough, database work, production
query, external resources, full-suite run, CI polling or push. Mission Control
owns pushing. The REST client billing-cycle writer remains explicitly out of
scope, as described above.

## Fallback service-calendar corrections (2026-12-03)

Client-cadence bucket and seat fallbacks now use the client's default service
calendar and `clients.billing_cycle`, matching ordinary service-period
synchronization, monthly valuation, the line editor and the billing trace.
A separate invoice profile still routes invoices; its cycle does not redefine
these service allowances. Default-profile windows (or legacy unprofiled client
windows) supply the calendar. This corrects the earlier repair that adopted the
landing profile's cycle only in the fallback readers.

Without a containing window, an unanchored weekly/bi-weekly bucket fallback
continues from the previous client window's exclusive end. It advances whole
cycles to the usage date, including after a partial prior window, instead of
starting a new allowance on each usage date. Recorded bucket history and
materialized service-period precedence remain unchanged.

Regressions exercise real bucket creation and reconciliation:

- Prior weekly window December 1–8 (exclusive), then December 10/15 usage:
  separate December 8–14 and December 15–21 allowances, each with 60 used
  minutes and zero overage. Bi-weekly, partial prior windows and legacy
  unprofiled windows are also covered.
- Monthly client/line assigned to a separately billed weekly profile, then
  December 8/15 usage: one monthly allowance with 120 used minutes and 60
  overage minutes. Results agree with and without materialized service periods,
  with and without a persisted default client window, and for line or assignment
  profile attribution.

Validation: 184 tests passed across nine focused suites; shared, billing
application and billing tooling TypeScript checks and whitespace checks passed.
No schema changed, so existing generated API artifacts remain applicable.
No browser, database, production query, CI polling or push was performed in this
repair round. The REST client-cycle writer remains the documented out-of-scope
gap. Existing invoice/browser evidence and integration commits are preserved.

### Semiannual copy-to-edit regression

Prospective pricing validation now canonicalizes contract-owned frequencies with
the same helper as boundary resolution. A copied `semiannually` or
`semi_annually` preset, persisted as `semi-annually`, accepts its next half-year
boundary even without materialized service periods. Rates and billing calendars
are unchanged. Regression coverage runs the actual preset-copy service with
mocked persistence through boundary resolution and validation, for all four
semiannual spellings and both original contract cadence and explicit conversion
to contract cadence. Invalid dates remain rejected.

Validation: nine regression cases failed before the fix; afterward all 88 tests
across the copy, boundary and cadence-wiring suites passed. Billing application
and tooling TypeScript checks and whitespace checks passed. No fresh browser or
database verification was needed for this validator-only change.
