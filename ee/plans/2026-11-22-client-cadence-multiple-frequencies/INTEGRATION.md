# Normal merge resolution: cadence and main

The recorded merges and the earlier repairs are **committed**. The Git metadata
permission blocker below is historical and has been resolved.

## 2026-12-03: integrate current main

Fetched and merged `origin/main` at `6f86e6f250` (60 missing commits) into
`105ea1a6f1` with a normal two-parent merge. No conflicts or product decisions
were needed. The four automatically merged files retain main's SearchInput,
ticket fixed-fee types/test registration and authorization coverage updates
alongside this card's cadence behavior. No reset, branch rebuild or push.
The old index.lock blocker no longer applies. Mission Control owns pushing.

Bucket fallback repair and focused validation are recorded below.
The excluded evidence directory remains untracked and untouched.

## 2026-12-03: off-anchor bucket fallback repair and validation

Merge `083f568613` has parents `105ea1a6f1` and `6f86e6f250`.
`git rev-list --count HEAD..origin/main` is zero. The branch diff has the same
294 paths before and after integration: no upstream-only paths leaked into the
card and no card paths were dropped. The repair adds the generic bucket-test
fixture (`server/src/test/unit/bucketUsageService.test.ts`), bringing the final
card diff to 295 paths. Only four card paths overlapped upstream,
listed in the integration entry above. Upstream added no billing-frequency or
cadence-owner writers. The REST `ClientService.ts` remains identical to main;
monthly valuation changes remain frequency-only. No schema or generated artifact
inputs changed in this round, so regeneration was unnecessary.

New bucket windows now read the actual client cycle window, or the client's
persisted anchor through `normalizeAnchorSettingsForCycle` and
`getBillingPeriodForDate`. Missing anchors use those canonical defaults
(including rolling weekly/bi-weekly defaults), never the assignment start.
Missing clients fail without writes. Contract cadence retains its assignment
anchor. Recorded usage preservation is unchanged and tested separately.

With a Wednesday December 2 assignment and Monday client boundaries, the weekly
allowances are November 30–December 6 and December 7–13. Bi-weekly allowances
anchored November 23 are November 23–December 6 and December 7–20. Sixty minutes
on each December 6/7 date reconciles to 60 minutes and zero overage in each
allowance. Materializing recurring periods afterwards, including a clipped first
service period, reuses those same records and still reconciles to zero overage.
Previously recorded off-anchor customer history is not rewritten.

Validation actually run:

- Both off-anchor regressions fail with the unmodified bucket implementation
  from `083f568613`, reproducing the assignment-anchored windows.
- Server runner: 131 tests passed, 1 failed across 11 suites. All 10 bucket,
  weighted-burn, engine timing, invoice preview, client-period generation,
  anchor validation and shared quote-builder suites passed (127 tests).
  The additional read-authorization coverage suite passed 4 of its 5 tests.
- Billing runner: 118 tests passed across 10 suites covering ClientContractsTab
  lifecycle/renewals/i18n, atomic Quick Add, preset cadence notices and approval,
  cadence frequency rules, rate impact and main's ticket fixed-fee windows.
- `npx tsc --noEmit -p shared/tsconfig.json` and
  `npx tsc --noEmit -p packages/billing/tsconfig.json` passed.
- Working-tree and branch-diff whitespace checks passed.

The authorization coverage check is **not green**. Running it with the original
bucket code from the merge commit reproduces exactly the same 15 unpinned
entries (contract-line semantics, service/configuration actions and REST
controller methods) and stale `contractActions.getContractOverview` pin as the
final code. This is a pre-repair baseline failure, not a passing check or a
reason to expand this bucket repair into authorization changes.

No browser or database was used this round; earlier verified browser and invoice
reproduction evidence is retained. No external resources, production access,
CI polling or push. The excluded evidence directory remains untouched.

## 2026-12-02: repair committed conflict markers

The starting HEAD, `ed25381fc4`, is a two-parent merge of `c63f3634be` and
`3949e8fd23`. There was no MERGE_HEAD or unmerged index entry, but two files
contained committed conflict markers:

- `HourlyServicesStep.tsx`: retain the per-line/prepaid alternate-frequency
  resolver and main's effective hourly minimum/rounding values. Keep main's
  zero/default wording and the cadence branch's resolved-frequency summary.
- `draftContractForResumeActions.test.ts`: retain both the prepaid-block and
  template-line query fixtures.

Main's new hourly-copy case in `contractLineService.clientOwnedMutation.test.ts`
also needed the destination client-cycle query fixture already present in its
fixed-line sibling. It now exercises the copy with both cadence validation and
explicit zero hourly terms.

Validation: 18 focused suites passed across billing and server, including hourly
defaults, alternate frequencies, prepaid resume, template choices, Quick Add
notices, legacy action/REST edits, cycle-change confirmation, review rate labels,
and first-invoice dates/copy. Billing application and tooling-test typechecks pass.
Working-tree `git diff --check` and `git diff origin/main --check` pass.

Fetched main is `de456807e7`, two commits beyond the integrated main parent:
`ebd542f831` (co-managed seat presentation/diagnostics) and `de456807e7` (version
bump). Their eight paths do not overlap this card's 267-path branch diff.
Engine code and `ClientService.ts` remain identical to main; monthly valuation
changes remain confined to effective frequency and its query inputs.

**Historical host handoff (completed):** Git staging/commit failed because the sandbox cannot create
`/Users/natalliabukhtsik/Desktop/projects/alga-psa/.git/worktrees/alga-psa-mc12/index.lock`.
No retry or broader permission was requested. Commit the five modified files,
then merge fetched `origin/main` normally; do not reset or rebuild the branch.
The repair is verified but remains unstaged. No push was attempted.

Read-only verification of the card database `server_mc12` confirms
`hatter@wonderland.com` already has the MSP Admin role, so no role write is needed.
No browser was driven, no external resources were created, and the untracked
`docs/evidence/alga-2026-0003120-draft/` directory was left untouched. Existing
slot reproduction and successful browser evidence remain the prior ledger's
evidence, not newly rerun checks.

## Recorded ancestry

```text
06127ad4bf  f569cd1bda  7ead18eb06   # normal merge of pinned main (2026-11-25)
012e32ba7f  06127ad4bf  6c7799c049   # merge of the then-current origin/main
9955675204  a7d82d2f49  4074d85bf4   # third merge (see below)
d0d1bd284e  23fac2f3a3  402bad55ed   # fourth merge (see below)
773b8f8a04  5373ce67ba  1cd8ba358e   # fifth merge (see below)
```

Both are real two-parent merges: `git merge-base --is-ancestor` holds for
`7ead18eb06` and for `6c7799c049`. The branch was never aborted, reset, rebuilt
or flattened into a single-parent snapshot.

## Resolved boundaries

All 13 conflicted paths were inspected against both parents. Their previously
reviewed HEAD versions already integrate main's changes, so those versions were
restored. This also removed the simulator test block duplicated by the automatic
merge outside its conflict markers.

- `ScenarioPanel.tsx` and its test retain main's per-line pricing schedules and
  currency behavior together with effective client-cycle labels and controls.
- `ContractDialog.tsx`, its date/save tests and singleton-guard wiring retain the
  atomic `saveQuickAddContract` path, local dates and duplicate-submit guards,
  with explicit preset-frequency approvals before writes and client-cycle loading guards.
- `contractLinePresetActions.ts`, `contractLinePresetActionErrors.ts` and
  `contractLinePresetCopyService.ts` retain main's transactional copy core and
  cadence choice validation, resolutions and localized action errors.
- `quoteToContractLines.ts`, both quote converters and the conversion integration
  test retain PR #4522's shared builder, quoted-rate handling and the shared
  `resolveConvertedRecurringLineCadence` decision.

The second merge was conflict-free: main's new work in this card's area was
confined to `creditActions.ts`, `invoiceModification.ts` and
`recordExternalPayment.ts`, none of which this card touches. Both sides were
verified rather than inferred from the clean merge — no file present in
`6c7799c049` is missing from the merged tree, and every file differing from it
was authored by this branch.

## Third merge: `4074d85bf4`

`origin/main` had advanced to `4074d85bf4`, 94 commits and 223 changed paths
past the second merge base. An earlier round could not fetch (sandbox network
policy); this round could, so the merge was taken rather than deferred —
`9955675204`, parents `a7d82d2f49` and `4074d85bf4`. `HEAD..origin/main` is now
empty.

Checked before taking it, not inferred from the clean merge:

- The intersection with this card's changed files is **eight generated
  artifacts and nothing else** — no hand-written file overlaps:

  ```text
  sdk/docs/openapi/alga-openapi{,.ce,.ee}.{json,yaml}   # 6
  server/src/lib/mcp/registry.generated.ts
  ee/server/src/chat/registry/apiRegistry.generated.ts
  ```

- None of the 94 commits adds a writer of `billing_frequency` or
  `cadence_owner`, so the policy still covers every authoring door. (This is
  the check that matters for this card: a new writer on main would bypass it
  silently, text conflict or no.)
- No OpenAPI path is lost from either side, and the card's
  `divergent_frequency_resolution` survives in all eight artifacts.

The eight were re-derived rather than accepted as text: `npm run
generate:openapi` and `npm run mcp:registry:generate` produce output
**byte-identical** to git's auto-merge (`git diff` empty afterwards), which is
the only meaningful correctness check for generated files. `alga-openapi.json`
/`.yaml` stay byte-identical to the `.ce` pair, as before (CE 888 paths /1262
routes, EE 925/1306).

## Fourth merge: `402bad55ed`

`origin/main` had advanced another 161 commits (454 changed paths) — tickets,
ITIL priority matrix and SLA work. `git merge-tree --write-tree --name-only`
reported no conflicted path before the merge was taken, and the merge itself
was clean: `d0d1bd284e`, parents `23fac2f3a3` and `402bad55ed`.
`HEAD..origin/main` is empty again.

Checked rather than inferred from the clean merge:

- The intersection with this card's changed files is the same eight generated
  artifacts plus `server/src/test/unit/product/support/readCoveragePinned.ts`,
  where the two sides edit disjoint regions (this card removed a
  `getContractTemplateLinesForClientWizard` pin, main removed a
  `boardActions.updateBoard` pin and added two activity-priority pins).
  `readAuthorizationCoverage.contract.test.ts` passes on the merged list
  (5/5), which is the only check that tells whether that resolution is right.
- The eight generated artifacts were re-derived again: `npm run
  generate:openapi` and `npm run mcp:registry:generate` leave `git status`
  clean, so the auto-merge equals the generator output (CE 1262 routes / 895
  registry entries, EE 1306 / 894; plain `alga-openapi.{json,yaml}` still
  byte-identical to the `.ce` pair).
- None of main's new commits adds a writer of `billing_frequency` or
  `cadence_owner` — the grep covers every file type, not only `.ts`/`.tsx` —
  so the authoring policy still covers every door.
- The branch's own diff against main lists the identical 253 paths before and
  after the merge: nothing of main's leaked in, nothing of the card's dropped.
- `packages/billing` typechecks (`tsc --noEmit`, plus the tooling-test
  project) against the merged tree.

## Fifth merge: `1cd8ba358e`

`origin/main` had advanced 34 commits, this time *through* this card's area:
PR #4582 (contract MRR pricing schedules) rebuilt the monthly valuation around
per-assignment discount charges. Five paths conflicted; the merge is
`773b8f8a04`, parents `5373ce67ba` and `1cd8ba358e`, and `HEAD..origin/main`
is empty again.

How each was resolved, and why it is not a product decision:

- `contractMonthlyValue.ts` — main moved monthly normalization out of a single
  `lineMonthlyCents` helper into the charge loop (`normalizeToMonthlyCents(
  periodGross, …)`) and into the two line-scoped discount reductions. The
  cadence rule moved with it: all three call sites take
  `effectiveFrequency(line)`, the helper this card already defined over
  `effectiveBillingCadence`. The line select keeps both sides' columns (the
  owner client's `billing_cycle`, main's line window and billing profile), and
  the row type keeps one `cadence_owner: string | null`; the duplicate the
  merge produced is dropped. No rate-resolution internals were touched, so
  card f5a2b52d's work is intact.
- `contractValuationPeriods.ts` (main-owned) — its `lines` parameter widened
  from `cadence_owner?: string` to `cadence_owner?: string | null`, the shape
  the column actually has. Type only; `=== 'contract'` / `!== 'contract'` read
  the same.
- `ContractOverview.tsx` — main's `recurring_amount ?? base_rate` header
  fallback and this card's client-cycle `billedFrequency` label are
  independent; both are kept.
- `contractSimulator.scenarioPanel.test.tsx` — two independent `it` blocks and
  two independent `Harness` prop sets, unioned.
- `draftContractForResumeActions.test.ts`, `contractWizardResume.clientOwnedDraft.test.ts`
  and (outside the conflict markers) `templateCadenceOwnerRoundTrip.actions.test.ts`
  — main's resume path now calls `clientScope.permits`, so every client-scope
  mock takes main's shape (`narrowed`/`apply` pass-through plus `permits`).
  The roundtrip file had ended up with two `vi.mock` registrations for that
  module, the later one without `permits`; it is folded into main's.
- `clientCadenceBillingFrequency.wiring.test.ts` — the source pin follows the
  code to its new call site and additionally asserts that nothing normalizes
  by `.billing_frequency` any more, which is the invariant the pin exists for.

Checked rather than inferred:

- `shared` and `packages/billing` typecheck clean against the merged tree.
- Green: billing cadence/audit suites (253), overview + resume + template
  roundtrip (43), `ee/server` simulator units (146), `contractReportActions`
  (56) and `contractWizardResume.clientOwnedDraft` (1). The three
  `contractSimulator.*.integration` suites need a database and fail the same
  way before the merge.
- The eight generated artifacts were re-derived (`generate:openapi`,
  `mcp:registry:generate`): `git status` stays clean, so the auto-merge equals
  the generator output.

## Scope

`git diff origin/main...HEAD --stat` lists this card's files only — 255 paths
against the merge base `1cd8ba358e`, with no main-owned file among them except
the one-word type widening in `contractValuationPeriods.ts` noted above.
Engine source,
migrations, the REST client update, account mapping and client merge remain
identical to main. `contractMonthlyValue.ts` still changes only cadence
normalization and its query inputs; rate resolution is untouched.
`git diff --check` is clean. Unrelated untracked evidence at
`docs/evidence/alga-2026-0003120-draft/` is left alone.

Do not push or merge the PR; Mission Control owns subsequent publication.

## Bucket review correction handoff (2026-12-02)

The two remaining bucket findings are corrected in the working tree: recorded
allowances settle once in their closing service period, and the first window
after a preserved allowance can recover rollover by its adjacent end boundary.
See PR_BODY.md for the settlement semantics. All 108 focused tests pass across
bucket periods, engine bucket timing, pure charge computation and charge
resolution. Billing TypeScript checking passes; diff whitespace checks pass.
No database, container or browser was used in this round.

`git fetch origin main` succeeded and advanced the local tracking ref to
`a41cb6a448`. It contains 45 commits absent from HEAD (`8b5f101fe0`), including
merged ticket-charge work. None changes the bucket implementation or tests
modified in this round. No merge is currently in progress; the earlier real
two-parent merges remain intact.

The requested staging/commit attempt failed before staging because the sandbox
denied creation of
`/Users/natalliabukhtsik/Desktop/projects/alga-psa/.git/worktrees/alga-psa-mc12/index.lock`.
Per operator instruction, it was not retried. Mission Control must commit the
eight changed files, then merge the fetched main on the host and run focused
checks on any integration conflicts. The remaining merge could not be completed
without the same prohibited index write. Nothing was pushed. The unrelated
`docs/evidence/alga-2026-0003120-draft/` remains untracked and untouched.


## Backdated history/localization handoff (2026-12-02)

Starting HEAD is `1675b6e067`, with no merge in progress and no tracked local
changes. The earlier bucket settlement and rollover fixes are already committed.
This round fixes the review's backward-anchor calculation and translates the
new history-conflict error through both action paths. No cadence policy,
rate-resolution or schema behavior changed.

Validation: 155 distinct tests passed across seven focused suites, billing
TypeScript checking passed, translation validation passed with no warnings,
and diff whitespace checks passed. Existing reproduction/browser evidence was
reused; no live app, database or container was used.

`git fetch origin main` failed with Operation not permitted on
`/Users/natalliabukhtsik/Desktop/projects/alga-psa/.git/worktrees/alga-psa-mc12/FETCH_HEAD`.
The one staging/commit attempt failed before staging on `index.lock` in that
same directory. Neither was retried. No merge was attempted without metadata
write access. Mission Control must commit the finished working-tree fixes,
then fetch/merge main and validate any integration changes on the host. The
existing tracking ref is still 45 commits ahead of HEAD on its side; integration
with those commits remains blocked, not complete.

`git diff origin/main...HEAD --stat` still shows the reviewed 274-file card
scope; this round adds only the bucket fixes, focused regressions, translations
and these handoff notes. The unrelated evidence directory remains untracked
and untouched. Nothing was pushed.

## Profile-scoped fallback review repair (2026-12-03)

Resolved the P1 competing-profile finding in `bucketUsageService.ts` and
`seatRevisions.ts` through the read-only shared `recurringLineSchedule.ts`
resolver. Both persisted-window queries filter the resolved invoice profile;
legacy null-profile rows are a default-only fallback. Existing invoice landing
rules decide line/assignment precedence and roll reporting-only/inactive
profiles into the default schedule. Profile-specific cycle overrides apply to
the fallback calculation too. No historical bucket rows are rewritten.

Focused validation (118 tests, five suites):

- Server harness: `bucketUsageService.periods.test.ts` (51),
  `bucketUsageService.test.ts` (17),
  `seatRevisions.clientCadenceBoundary.test.ts` (29), and
  `billingEngine.bucketTiming.test.ts` (5).
- Billing package harness: `contractLineServiceMembershipEditing.test.tsx` (16).
  Running this UI suite under the server harness first produced four unhandled
  missing-`getTenantContext` mock errors despite passing assertions; its own
  package harness completed without errors.
- `tsc --noEmit -p shared/tsconfig.json` and billing `npm run typecheck`
  (application plus tooling tests) passed. `git diff --check` passed.

The current `origin/main` tracking ref is an ancestor of HEAD. Existing
integration commits, atomic Quick Add with client-cycle load guards, conditional
schedule notices, header frequency edit guard, and unanswered client-cadence
template resume choices remain intact. This round changes only the two fallback
readers, their shared resolver, focused fixtures/tests and these review notes.
No schema or generated artifact changed. Prior invoice/browser evidence is
reused; no new browser or database run is claimed. The unrelated evidence
directory remains untracked and untouched. No push or CI polling was performed.

## Canonical service-calendar review repair (2026-12-03)

Supersedes the preceding profile-scoped fallback repair's calendar selection.
Invoice landing and service cadence are separate decisions: the fallback now
uses the default client's service calendar, consistent with synchronization,
valuation, the line editor and trace. `recurringLineSchedule.ts` no longer lets
an invoice-profile override redefine bucket or seat periods. Invoice routing
itself is unchanged. `bucketUsageService.ts` also continues unanchored weekly
and bi-weekly periods from the previous exclusive end when the current window
is absent, matching cycle creation even after a partial prior window.

The revised bucket and seat tests failed on the reviewed implementation (10
failures) before the repair. Final focused validation passed 184 tests across
nine suites:

- Server harness: `bucketUsageService.periods.test.ts` (55),
  `seatRevisions.clientCadenceBoundary.test.ts` (29),
  `bucketUsageService.test.ts` (17), `billingEngine.bucketTiming.test.ts` (5),
  `billingCycleAnchors.test.ts` (8),
  `clientCadenceServicePeriods.domain.test.ts` (10),
  `recurringServicePeriodSync.wiring.test.ts` (1), and
  `contractBillingTrace.test.ts` (43).
- Billing harness: `contractLineServiceMembershipEditing.test.tsx` (16).
- `tsc --noEmit -p shared/tsconfig.json` and billing `npm run typecheck`
  (application and tooling tests) passed; `git diff --check` passed.

The rolling regressions compare creation/reconciliation with absent and present
service periods, explicit default-profile and unprofiled history, and a partial
prior window. The monthly/weekly-profile regressions cover line and assignment
attribution, absent/present default client windows and absent/present service
periods: all retain one monthly allowance and the same overage.

Standing feedback rechecked: Quick Add keeps atomic saving, blocks until the
client cycle is known and limits its notice to client-cadence selections;
header saves only write an edited frequency; template resume leaves the client
frequency choice unanswered; the cycle refresh preserves legacy mismatches;
quote conversion still uses the shared builder/cadence helper. The REST client
cycle writer stays out of scope. Existing policy, authoring, reports, audit,
Option 2 follow-up and generated artifacts are retained without product changes.
The origin/main tracking ref is already an ancestor of HEAD; existing two-parent
integration merges remain intact. No fetch or new integration was needed for
these two findings. The branch diff remains within this card's existing files.

No browser, DB, production, external service, CI polling or push was used.
Existing invoice and browser evidence is reused. The unrelated evidence
folder remains untracked and untouched.

## Seat boundary resolution and save validation (2026-12-03)

Addressed both remaining seat-boundary findings in `seatRevisions.ts`:

- The editor's client-cadence fallback and prospective save validator now use
  one calendar calculation, including client anchors, default-profile windows
  and legacy null-profile windows. Stored line frequencies and separate invoice
  profiles cannot change the client service calendar. A quarterly-labelled line
  on a monthly client resolves November 1 on October 6 and accepts that date.
- Recorded containing windows keep their exclusive end. Expired rolling windows
  continue from that end, so a partial weekly December 1–6 window resolves
  December 13 for a December 10 edit, rather than December 15.

The expanded boundary regressions failed on the previous implementation (26
failures), then passed after the repair. Final focused validation passed 67
tests across `seatRevisions.clientCadenceBoundary.test.ts` (44),
`contractLineServiceMembershipEditing.test.tsx` (16) and
`RecurringUnitSchedulePanel.test.tsx` (7). Coverage includes resolver-to-validator
agreement for every client cycle and configured anchors, profile selection,
partial containing/expired windows, rejection of noncanonical dates, assignment
bounds, billed-history guards, and unchanged contract-anniversary boundaries.
Billing application and tooling TypeScript checks passed; whitespace checks
passed. The shared dormant-line fixture now supports the validator's reads too.

Prior implementation, invoice reproduction, browser evidence and integration
merges are retained. Standing feedback remains satisfied: atomic Quick Add waits
for the client cycle and conditions its notice on selected cadence; header saves
do not change an untouched frequency; template resume leaves client-period
approval unanswered; cycle refresh preserves legacy mismatches; quote conversion
uses the shared builder and cadence helper. The REST client-cycle writer remains
the documented excluded gap. No schemas or generated artifacts changed.

No new browser, DB, external resource, production query, CI polling or push was
performed. The unrelated evidence directory remains untracked and untouched.

## Copied semiannual pricing boundaries (2026-12-03)

The client-calendar repair above did not cover contract-owned semiannual
copies. `validateProspectivePricingBoundary` still read the raw frequency,
rejecting the canonical `semi-annually` spelling persisted by the copy resolver.
It now uses `canonicalCadenceName`, matching boundary resolution and preserving
the existing anniversary calculation and billed-history guards.

The new `contractLinePresetCopy.semiannualBoundary.test.ts` calls the actual
transactional preset-copy service with mocked persistence, then feeds its
persisted cadence into boundary resolution and validation without materialized
periods. All four semiannual spellings are covered for contract-owned sources
and client-owned sources explicitly resolved to contract cadence. The copied
90000 rate is preserved; the January 1, 2027 boundary is accepted when evaluated
on October 6, 2026, while off-cycle and mid-period dates are rejected. The
existing contract-owned boundary cases now validate the resolved date too.

Before the fix, nine regressions failed with the reviewer's materialization
refusal. Afterward, 88 tests passed across the copy, boundary and cadence-wiring
suites. Billing application and tooling TypeScript checks and whitespace checks
passed. No schema, generated artifact, engine amount or client calendar changed.
Prior reproduction and browser evidence are reused; no new database, browser,
external resource, production query, CI polling or push was performed.
