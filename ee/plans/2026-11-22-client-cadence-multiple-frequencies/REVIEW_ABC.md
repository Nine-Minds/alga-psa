# Review closure: A, B and C

The approved Option 1 implementation is retained. This review changes no engine
invoice amounts and does not reopen the excluded REST client-cycle writer.
The table records implementation commits; documentation-only entries are part
of the documentation commit containing this report.

| Item | Status | Commit | Change and coverage |
| --- | --- | --- | --- |
| A1 | Done | `817069b2ec` | Missing default profiles return a null profile ID and use the pre-profile calendar, without writes. Both callers have no-profile regressions in `seatRevisions.clientCadenceBoundary` and `bucketUsageService.periods`. All twelve requested integration suites pass below. |
| A2 | Done | `817069b2ec` | The auth test imports the exported core i18n path. `localizeActionError`: 25 passing tests, also verified with the auth package runner. No package export added. |
| A3 | Done | `817069b2ec` | The test was wrong: the picker emits only changed hourly overrides; the copy service merges unchanged stored rounding. The regression now expects the changed minimum only and verifies the displayed rounding remains 10. `ContractLinePresetPicker.hourlyTerms`: 5 passing tests, also verified with the billing package runner. |
| A4 | Done | `e1be56c6cc` | User-reachable calendar reads check owner/assignment client scope; wizard saves use the existing scoped cycle lookup. No new exemptions relative to main; stale pins removed, with five historical exemptions restored in the follow-up below. `readAuthorizationCoverage.contract`: 5 passing tests; `contractLineClientScope`: 2, plus action/REST compatibility coverage. |
| A5 | Done | `817069b2ec` | Added both missing persisted-period readers to the inventory. `servicePeriodFirstBillingPlan.contract`: 66 passing tests, including T003. |
| A6 | Done | Implementation commits above | Every named A suite was run successfully. Exact result lines are recorded below; none is classified as pre-existing or unrelated. |
| B1 | Done | `236d75af2b` | Header editability depends on line cadence, independently of schedule fetch success. The real rendering regression rejects the fetch, checks the unavailable notice and absent selector, then saves a name edit without `billing_frequency`. `ContractDetail.unsavedChanges`: 9 passing tests. |
| C1 | Done | `e1be56c6cc` | REST copy retains prepaid configuration and synchronizes issuances in the same transaction after configuration copying. A real database regression asserts the copied prepaid line has issuances. `contractLineService.recurringPeriods.db`: 21 passing tests. |
| C2 | Done | `817069b2ec`; documentation commit | Contiguous recorded history retains its window until a gap, now stated accurately in the comment and PR limitations. Unknown cadence after partial history opens a clipped continuation only if containment/non-overlap guards pass. Tests cover continuation and reuse inside the partial row. `bucketUsageService.periods`: 58 passing tests. |
| C3 | Done | `c65977b77e`; documentation commit | Accepted divergent supported quotes retain contract-anniversary cadence. Missing client cycle uses the verified engine default, monthly. Both converter entry points refuse unsupported items before any writes and preserve item-specific localized messages. `quoteConversionCadenceRefusal`: 2 tests covering weekly and bi-weekly in both paths; cadence domain: 73 tests including both null-cycle cases; workflow display tests pass. F46 required no change. |
| C4 | Done | `c65977b77e`; documentation commit | Existing activity behavior retained and documented: annual airgap and monthly connected licenses both use contract cadence. `appliance-license-cadence`: 2 passing activity tests. |
| C5 | Done | Documentation commit | PR body records the operator-supplied 469 contracts, 19 null owners, no assignments for those 19, and no owner/assignment disagreement. Documentation reviewed; no production query executed. |
| C6 | Done | Documentation commit | UTC audit-date limitation documented. Audit date code unchanged as requested; documentation review applies. |
| C7 | Done | Documentation commit | REST release notes state conditions, statuses, codes and remedies for changed line frequencies, protected cadence changes, copy/assignment and quote refusal. They distinguish unchanged legacy edits and clarify that the current route exposes PUT, not a new PATCH endpoint. Checked against service policies and route exports. |
| C8 | Done | `e1be56c6cc`, `c65977b77e` | Canonicalize frequency summaries; scope wizard cycle reads; allow contract cadence with an unknown client cycle; filter/reset unsupported contract frequencies in basics, custom dialog and simulator; correct every bi-weekly label in French/Italian. Domain, wiring, wizard resume, basics/review, custom dialog and simulator tests pass; translation validation reports zero errors/warnings. |
| C9 | Done | Documentation commit | Replaced stale integration/session notes with current behavior and verification; removed the push/merge prohibition and local environment details. Operator query folds all canonical cadence aliases. Read-authorization failure is recorded as resolved. Documentation review and whitespace checks pass. |

## Required A suite results

Integration output (all requested suites, isolated disposable PostgreSQL):

```text
✓ |node| src/test/integration/stopwatch/stopwatchSeatLog.integration.test.ts (6 tests)
✓ |node| src/test/integration/timeEntryWorkItemDeletionBilling.integration.test.ts (7 tests)
✓ |node| src/test/integration/stopwatch/stopwatchApiService.integration.test.ts (15 tests)
✓ |node| src/test/integration/stopwatch/stopwatchLog.integration.test.ts (14 tests)
✓ |node| src/test/integration/timeEntryPeriodPickerLock.integration.test.ts (8 tests)
✓ |node| ../shared/workflow/runtime/actions/__tests__/businessOperations.time.db.test.ts (15 tests)
✓ |node| src/test/integration/timeEntryBucketDrawAdjustment.integration.test.ts (4 tests)
✓ |node| src/test/integration/contractLineFixedRateBasisPair.integration.test.ts (13 tests)
✓ |node| src/test/integration/bucketUsageIntegration.test.ts (12 tests)
✓ |node| src/test/integration/bucketUsageReport.integration.test.ts (4 tests)
✓ |node| src/test/integration/bucketUsageOverlayIntegration.test.ts (3 tests)
✓ |node| src/test/integration/api/timeEntryService.contractLineLinkage.integration.test.ts (10 tests)
Test Files  12 passed (12)
     Tests  111 passed (111)
```

The workflow database suite includes T002 and T004. Durations and heap-size
suffixes are omitted from result lines for readability.

Final required unit run:

```text
✓ |jsdom| ../packages/billing/src/components/billing-dashboard/contracts/ContractLinePresetPicker.hourlyTerms.test.tsx (5 tests)
✓ |node| src/test/unit/product/readAuthorizationCoverage.contract.test.ts (5 tests)
✓ |node| src/test/unit/docs/servicePeriodFirstBillingPlan.contract.test.ts (66 tests)
✓ |node| ../packages/billing/tests/seatRevisions.clientCadenceBoundary.test.ts (45 tests)
✓ |node| src/test/unit/billing/bucketUsageService.periods.test.ts (58 tests)
✓ |node| ../packages/auth/src/lib/localizeActionError.test.ts (25 tests)
Test Files  6 passed (6)
     Tests  204 passed (204)
```

## Additional focused verification

- Copied prepaid periods/issuances: 21 tests passed against the same disposable
  PostgreSQL instance. The instance and its database were removed afterward.
- Combined bucket, authoring, cadence domain, inventory, quote refusal, scope and
  header regression run: 249 tests passed across eight suites.
- Wizard resume, quote refusal and repository authorization rerun: 29 tests
  passed across three suites.
- Simulator and workflow-error display: 35 tests passed across two suites.
  License activity: two tests passed.
- Custom line semantics: 13; basics/review: eight; wiring: 36; REST client-owned
  mutations: ten; membership editor: 16; template/service action compatibility
  and scope: 21. These are per-suite results, not a deduplicated total.
- Billing application, billing test-tooling, shared and server TypeScript checks
  passed. The server check required an increased Node heap after exhausting its
  default heap; the completed check exited successfully.
- Translation validation: ten locales checked, zero errors, zero warnings.
  Pseudo-locales were regenerated. `git diff --check` passed.
- No schema changed in this review, so existing OpenAPI/MCP generated artifacts
  remain valid. No full suite, CI wait or browser walkthrough was performed.

## Approved plan accounting

The earlier implementation already supplies the six-window engine reproduction,
shared authoring policy, all requested writers, authoring UI, effective-frequency
reporting, mismatch audit, tests, Option 2 PRD, historical two-parent integrations
and generated API artifacts. This review closes the named A/B/C gaps in those
areas without changing the approved design. The reproduction evidence was
retained; it was not rerun as a new invoice reproduction in this review.

Production exposure queries and customer remediation remain operator actions.
Only the supplied exposure figures were documented. The unrelated untracked
evidence directory is excluded from these commits.

## Follow-up: server-action compilation and REST fixtures

The reviewer’s two findings were reproduced on `250b39e8fd` and repaired:

- Moved the cadence import below the `use server` directive in
  `contractActions.ts`. The installed Next.js SWC server-action transform
  rejected the previous source with the misplaced-directive error and accepted
  the repaired source, including emitted server-reference registration.
- The REST cadence suite reproduced eight failures before the fix. Its copy
  and create-with-lines fixtures now supply the contract owner and assignments
  read by the real scope guard. Assertions verify both clients are authorized;
  two additional denial cases prove copying/attachment stops before line writes.
  Production scope checks remain unchanged.
- Fixing the directive also makes this module visible to the authorization
  scanner. Five exemptions had been incorrectly removed while the module was
  invisible. Restored those exact existing `origin/main` entries for
  `addContractLine`, `getContractsWithClients`, `getDraftContracts`,
  `updateContractLineAssociation`, and `updateContractLineRate`. These remain
  historical scope gaps, not new authorization coverage. The genuinely resolved
  `getContractOverview` exemption remains removed.

Final focused run: **77 tests passed across six suites** using the server Vitest
configuration with one worker:

| Suite | Passing tests |
| --- | ---: |
| `contractLineService.clientCadenceFrequency` | 43 |
| `contractLineService.clientOwnedMutation` | 10 |
| `contractLineClientScope` | 2 |
| `contractActions.clientCadenceCopy` | 5 |
| `contractActionsAuthorization` | 12 |
| `readAuthorizationCoverage.contract` | 5 |

`git diff --check` passed. No schemas changed, so artifact regeneration was
unnecessary. Prior database and browser evidence is retained; neither was rerun.
No external resources were created, no production operations were performed, and
no CI jobs were monitored. The earlier A/B/C fixes and historical merges remain
intact; this follow-up changes no billing policy or amount calculation.


## Follow-up: unavailable schedules and localized scope refusals

The latest review's two findings were still present at `2d305716a5`. The
previous follow-up above addressed compilation and REST fixtures; it did not
close these distinct display/error-handling findings.

- `ContractLines.tsx` now shows an unavailable client schedule instead of falling
  back to the authored frequency. The editor explains that cadence changes and
  mismatch checks need the schedule. Both directions of the cadence switch are
  disabled and guarded while the schedule is unknown; unrelated edits still
  save without changing the stored frequency. Contract-cadence frequency display
  and editing retain their existing behavior.
- The client-scope guard carries a translation key. Semantics, configuration,
  membership and unit-pricing action catches preserve it in returned permission
  errors. `getNextContractServiceBoundary` now catches the expected denial;
  `updateContractLineService` awaits its transaction so the denial reaches its
  catch. Unexpected boundary failures still propagate to the caller.
- `RecurringUnitSchedulePanel` displays both returned boundary errors and
  rejected bootstrap requests. Neither path loads pricing for an invented
  boundary. Existing `withAuth` localization supplies translated text to the
  legacy usage transition dialog without changing that dialog's flow.
- Added three keys in all nine language resources and regenerated both
  pseudo-locales. No API schema or billing calculation changed.

Validation in this follow-up:

- 125 tests passed across nine focused suites: client scope (7), recurring
  schedule panel (9), panel translations (2), membership editing (22), membership
  actions (4), template service actions (15), action localization (25), cadence
  wiring (36), and read-authorization coverage (5).
- 46 authoring/localization UI tests passed across two additional suites.
- The new cases cover failed, forbidden and pending schedule reads for both
  cadence owners, unchanged frequency on unrelated saves, both denied/rejected
  panel bootstrap paths, and five action entry points returning a real French
  permission message before calendar reads or writes.
- Billing application and tooling-test TypeScript checks passed. Translation
  validation reports zero errors and warnings. `git diff --check` passed.

The approved plan and A/B/C work above remain intact. Existing six-window
invoice evidence and the recorded browser check were retained, not rerun.
No full suite, CI monitoring, production operations or external resources were
used. The unrelated untracked evidence directory remains excluded. OpenAPI/MCP
regeneration is unnecessary because this follow-up changes no schema.

## Follow-up: frequency-refusal client-scope disclosure

The new P2 finding remained present at `1ad4685594`, independently of the prior
A/B/C fixes above. Six regression cases reproduced it: custom creation, generic
creation and standalone preset copying each returned the destination's cycle
when either its owning client or an assigned client was outside the caller's
scope, despite having billing-create permission.

- `contractLinePresetActions.ts`, `contractLineAction.ts` and the shared
  `contractLinePresetCopyService.ts` now call the existing contract-client scope
  guard before reading the cycle or writing a line. The shared copy core covers
  standalone and composite saves. Its caller type now requires the authenticated
  user's roles, as required by scope authorization.
- Both action error readers retain the existing localized scope-denial key.
  Denied responses contain no cycle, authored-rate or frequency-choice payload.
- Removed exactly the three now-resolved authorization exemptions. The earlier
  broad mutation gaps are not treated as proof that these reads were authorized.
- Persistence fixtures now supply owner/assignment data. Coverage checks denied
  access before the cycle query, line/configuration writes, period sync and
  analytics; authorized preset choices and unowned generic authoring still work.

Validation: **119 tests passed across eight focused suites**: preset cadence
actions (18), semiannual preset boundaries (8), client scope (7), legacy line
updates (21), contract copy choices (5), contract authorization (12), REST cadence
compatibility (43), and repository read authorization (5). Billing application
and tooling TypeScript checks and `git diff --check` passed.

The previous A CI repairs and C human-review changes remain complete as recorded
above. No engine amounts, schemas, rate normalization, client-cycle writers or
UI behavior changed in this follow-up. Existing invoice/browser evidence and
generated artifacts were retained; database reproduction, artifact regeneration
and browser checks were not repeated. No CI monitoring, production operations,
pushes or external infrastructure were used. The pre-existing untracked evidence
directory remains excluded.

## Follow-up: remaining refusal paths and a shuffled audit suite

The two new findings were present at `4f5df4cbb1`.

Finding 1 — the frequency refusal still named an out-of-scope client's cycle on
three paths the earlier pass did not reach. All three now authorize the owning
and assigned clients before the calendar read:

- REST `ContractLineService.resolveClientCycleForUpdate` (both `update` and
  `updatePlan`), before `getOwnerClientBillingCycleForContract`.
- `saveContractLineEdit` and `contractLineAction.updateContractLine`, which reach
  the policy read in `contractLineUpdate.ts`.
- `contractActions.addContractLine`, which reaches the template-attachment read
  in `contractLineRepository.ts`.

The sweep then closed every remaining writer of the same kind rather than
waiting for another pass to name them:

- `contractActions.updateContractLineAssociation` → the mapping writer's policy
  read in `contractLineRepository.ts` (`updateContractLineRate` reads no cycle,
  so it is untouched).
- `contractLineMappingActions.addContractLine` and
  `updateContractLineAssociation` → the model reads in `contractLineMapping.ts`.
  These are the actions `ContractLines.tsx` calls directly.
- `clientContractLineActions.updateClientContractLine` and
  `addClientContractLine` → both cycle reads now go through one
  `readOwnerCycleInScope` wrapper that authorizes before reading.

The gate moved to `shared/billingClients/contractClientScope.ts`, beside the
cycle read it guards, so the billing package, the clients package and the REST
services share one definition; `packages/billing/src/lib/billing/
contractLineClientScope.ts` re-exports it and every existing import is
unchanged. Both mapping and client-contract-line error readers now preserve the
gate's translation key on the returned permission error.

Removing those gaps resolved seven pinned read-coverage exemptions, which the
scanner then reported as stale. Deleted exactly those seven:
`contractActions#addContractLine`, `contractActions#updateContractLineAssociation`,
`contractLineAction#updateContractLine`, `contractLineSaveAction#saveContractLineEdit`,
and `ApiContractLineController#update`, `#bulkUpdatePlans`, `#bulkUpdateContractLines`.
The remaining historical entries (`getContractsWithClients`, `getDraftContracts`,
`updateContractLineRate`, `upsertContractLineTerms`) stay: they are pre-existing
gaps this card does not close.

Finding 2 — the audit amount cases initialized their fixtures without the client
scope mock, which only the sibling authorization block set up, so all nine threw
on `clientNarrowing.narrowed` under shuffled execution. That block now
initializes the scope mock itself. Verified with `--sequence.shuffle` both in the
billing runner and in the server runner alongside the REST suite. One REST
fixture (`rejects moving a divergent contract-cadence line onto the client
schedule`) built its own transaction stub and needed the owner/assignment tables
the real guard reads.

Validation in this follow-up:

- Billing: 126 tests passed across eight scope/cadence/authorization suites, and
  175 across ten further cadence domain, audit, preset and authoring-UI suites.
- Mapping-action suites: 23 tests passed across five suites.
- Server: 58 tests passed across three REST cadence suites; all five product
  coverage contracts pass (read authorization, permission, write admission, route
  entry points, fixtures) — 22 tests.
- Clients: the recurring-compatibility suite passes with a new denial case
  proving the copy stops before the insert and the clone, and that the refusal
  carries the scope key and no cycle.
- `tsc --noEmit` passed for `packages/billing` (app and tooling tests),
  `packages/clients`, `shared` and `server`.

No engine amount, schema, rate normalization, client-cycle writer or authoring
UI behavior changed here, so no artifact regeneration was needed. Earlier
invoice and browser evidence is retained, not rerun. No CI was monitored, no
production operation performed and no external resource created. The pre-existing
untracked evidence directory remains excluded.
