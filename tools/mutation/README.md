# Scoped mutation pilot

Run `npm run test:mutation:pilot` from the repository root after `npm ci`, using Node 22 or newer within the repository's supported range. The command mutates only calendar month-end close eligibility and authorization scope intersection, runs their maintained behavioral tests, and writes HTML, JSON and a source-checked summary under `reports/mutation/`.

The `Scoped mutation pilot` workflow runs for changes to these modules, their tests or the pilot's dependencies/configuration, and supports manual dispatch. It fails on runner errors, a sandbox that omits a local module the suites import (checked by `tools/mutation/sandbox.test.mjs` before Stryker starts), missing scope, stale source, empty mutation sets and execution errors/timeouts. It reports surviving and uncovered mutants without imposing a mutation-score release gate. It does not substitute for browser, database or tenant-boundary testing.

## Compatibility and scope

Stryker core and its Vitest runner are pinned to 10.0.0. Their published packages require Node >=22 and Vitest >=2. The pilot was executed with the repository's root Vitest 4.1.10; the same strengthened test files also passed under the existing server Vitest 3.2.7. The plugin uses the installed Vitest and per-test coverage; see the [official runner documentation](https://stryker-mutator.io/docs/stryker-js/vitest-runner/).

The small sandbox contains the real policy modules and their dependencies. The authorization test imports the kernel package directly rather than bootstrapping the server authorization singleton. Neither policy is mocked. All mutation operators remain enabled and no survivors are excluded from the score.

## Reviewed baseline, 2026-09-06

The first run generated 83 mutants: 70 killed, seven survived and six uncovered, using 23 tests. It exposed a circular assertion that compared authorization output to its own mutable constant, a missing non-monthly-period rejection, and untested legacy ISO boundaries, timezone fallbacks and boolean eligibility callers.

After strengthening those behaviors, 31 tests killed 79 mutants; three survived and one remained uncovered. Both Stryker runs took about three seconds locally with two workers, excluding dependency installation. This is a local runtime observation, not a CI performance target. The [reviewed baseline](../../ee/docs/plans/2026-09-05-production-regression-prevention/evidence/mutation-pilot-baseline.json) records source hashes, versions, counts, remaining mutation locations and their explanations.

The three survivors preserve the public result: missing instants still lead to an ineligible result after conversion fails; an invalid default timezone still falls back to UTC; and undefined and null from failed conversion are both rejected by the only caller. The uncovered array fallback requires a missing `constraints` property, which is outside the required `AuthorizationScope` type. It remains visibly uncovered, not classified as a passing test.

Review new survivors against the business contract. Add behavioral assertions when a mutant changes a meaningful outcome, retain explanations for equivalent mutants, and keep uncovered behavior visible. Expanding the selected modules or changing test/runtime versions creates a new baseline; do not compare its percentage with this one as if the denominator were unchanged.

## Mutation experiment for test selection

Use Node 22 and the installed workspace dependencies. Run `npm run test:mutation:impact`
from a clean checkout. The separate **Mutation test selection experiment** workflow
runs weekly on Sunday at 06:37 UTC and supports manual dispatch. It only reports
results and adds no push or pull request check.

1. A clean Vitest run records executed functions, file reads and worker durations
   for the fixed reference suites in [impact-scope.mjs](impact-scope.mjs).
2. Stryker mutates the listed modules in its sandbox. Each mutant runs against
   the entire reference set with early exit disabled. The reference runner drops
   Vitest's per-test coverage hints and rejects test filters. The evaluator checks
   original sources, suite and test identities, completed counts and killing IDs.
3. The [combined selector](../../docs/reference/test-impact.md) gets the original
   file and line range for each mutant and the clean baseline. A plan detects a
   mutation if it includes any test file that killed it. This estimates selection
   assuming the same tests would fail in isolation. The experiment also measures nested 5%,
   10% and 15% plans against the reference, without historical failures.

The baseline in UTC includes billing, authorization, dates, durations,
inventory order transitions, scheduling capacity, project task webhook changes
and notification priority. New York and Tokyo repeat the date mutations with
all reference tests. Each zone gets its own clean trace, timings and independent
Stryker run. Extra zones are confined to date-sensitive modules.

`zones.json` summarizes distinct edits across zones. The join uses the file,
source span, operator and replacement because Stryker renumbers mutations when
scope changes. An edit counts once if any zone kills it. Selection earns credit
only if it includes a killing file in the same zone. Costs stay per zone.
Review the UTC files at the artifact root and the other runs under
`America-New_York/` and `Asia-Tokyo/`.

Review `reports/mutation/impact/summary.md` for detection and cost per plan and
misses by module. In `selection.json`, look up a missed ID in `details` to compare
the plans with the files that caught it. Match that ID in `mutation.json` for
the operator, replacement and failing assertions. Actions retains the artifact
for 30 days.

Only completed kills enter the detection denominator. Survivors are candidates
for test improvements or equivalent changes. Both kills and survivors contribute
to the worker-time estimate. Timeouts, uncovered mutants and errors are separate
outcomes. Repeated changes to a single function are correlated. These focused
suites provide a comparison within their scope.
Use real failing revisions to assess transfer to the server suite.

To change the experiment, edit the module and suite lists together. Add any
additional source dependencies to the sandbox and resolve workspace imports in
the experiment's Vitest config. Keep the reference set independent of selector
predictions. Compare results on the same scope and review new survivors.

## Integration, database and browser probes

The **Mutation test selection experiment** also runs an independent regression job
weekly and on manual dispatch. It uses the same planner as the integration and
browser shadow reports. It adds no work to push or PR builds.

Use the Actions workflow for an isolated checkout, disposable PostgreSQL and
Redis services and Chromium. For local reproduction, use a disposable clone with
the same dependencies and test environment as the workflow, then run
`node tools/mutation/run-regression.mjs` at the repository root. **The DB suites
recreate test_database and the runner temporarily edits tracked source files.**
Do not point it at a shared database or a working checkout.

- Each [case](regression-cases.mjs) declares one production edit and a fixed
  reference suite chosen independently of the selector. The job freezes all
  predictions from source paths before running the first control.
- The original and restored suite must pass. Both executions with the fault
  must reproduce the same failing assertions. The case is inconclusive if
  collection changes, tests skip or retry, or an infrastructure error occurs.
  An inconclusive case fails the experiment. A confirmed selector miss or a
  surviving mutation remains visible in a successful measurement.
- The [browser probes](regression-browser.mjs) run an existing Playwright test
  in Chromium with the real portal component and a local mail stub. The two
  edition predictions score the same observation. They do not constitute two
  independent failures or a production browser audit.
- The artifact contains the revision, source digests, predictions, result table
  and four JSON reports per completed case. A caught fault means a selected
  file detected it. A miss means the plan omitted all observed failing files
  in this reference. Other suites may also catch the fault. A full selection
  or survivor provides no evidence about selective detection.

Count distinct faults and witnesses by lane. Repeating the same probes each
week checks for drift. It does not increase the independent sample size.
Review misses and verify results on separate changes before tightening a gate.
