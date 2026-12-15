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
