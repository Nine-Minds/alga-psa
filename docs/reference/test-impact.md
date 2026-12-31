# Server unit selection in GitHub Actions

The **Production regression tests** workflow requires the combined selector's
20% plan for server units on pull requests and pushes. Other suites, calendar
time zone checks, assertion verification and the retry policy keep their own
requirements. The 5%, 10% and 15% plans are comparisons only.

## How the gate works

1. The planning job reads the candidate inventory from Git, resolves the diff,
   restores a main runtime map and freezes the four plans before tests run.
   For a PR merge checkout, the diff starts at its first parent after verifying
   the second parent matches the PR head. Only maps from the base or an ancestor
   in the fetched history are eligible. The current candidate cannot seed itself.
2. The combined plan always includes changed or previously unobserved tests,
   known file and directory readers, prior hits on changed named functions,
   relevant failure history and at least one observed consumer of each changed
   runtime module. Reverse import distance, module loads and name overlap rank
   additional files by score divided by the square root of their estimated cost.
   A test uses the committed timing sample, then the previous observation, then
   the median sample time. Each shard needs at least one file, so very small
   plans fill vacant slots from the ranking.
3. Each shard verifies the planning job's SHA-256 digest, candidate revision,
   complete Vitest file discovery and its own assigned partition. The merge
   verifies that the partitions cover the selected set exactly. The aggregate
   independently checks repository candidates against discovery and reconciles
   the selected files and their assertions with raw results. Missing, stale
   or inconsistent evidence fails the gate.
4. Repository inventory uses full file discovery. Case registration, pass
   counts and coverage describe only executed files. Partial runs publish
   `server-unit-selected-coverage` for loaded sources. Full runs publish
   `server-unit-coverage` and can update the full coverage metrics sheet.
5. On main, complete observations replace runtime edges and timings for
   executed tests. The remaining tests retain their last known evidence.
   Deleted tests drop out. The cache is disposable and concurrent runs can
   have different starting maps.

A missing diff, missing or unusable baseline, analysis error or shared setup
change such as a lockfile or Vitest configuration requests full execution.
A manual dispatch of **Production regression tests** also runs the full server
unit inventory because it has no push base. The first run after changing the
coverage provider is a full run. Once a shared plan exists, consumers cannot
independently substitute another selection.

## Reading the comparison

The `server-unit-impact-<attempt>` artifact contains `prediction.json` and
`observation.json`. Each smaller plan packs its budget from the next larger
plan's choices, preserving mandatory matches even above budget. This nesting
prevents a cheaper file outside the live run from filling a smaller plan.
An independently packed budget could choose different files.

| Field | Meaning |
| --- | --- |
| `reference`, `unknown` | Actual execution scope and number of unexecuted files |
| `estimatedFullMs`, `estimatedMs` | Historical estimates for full and planned work |
| `totalMs`, `selectedMs` | Measured worker time for the reference and its subset |
| `missed`, `missedRetries` | Observed final failing files and retry-only passes excluded by a plan |
| `detected` | Whether any observed final failure is selected, or null when there are none |

A clean subset gives no information about skipped failures. A plan cannot
demonstrate its own recall. Savings against the live reference use measured
worker times. Savings against the entire inventory are estimates unless the
full suite ran. Neither includes shared setup, queues or coverage processing.
Use the [independent mutation experiment](../../tools/mutation/README.md#mutation-experiment-for-test-selection)
or a manually dispatched full run for evidence outside the selected set.

## Local use

Use Node 22 and the workspace dependencies. For a fast preview using the
committed duration sample, run `node scripts/test-impact.mjs --base HEAD^`.
This preview can omit new files. With complete full-run shard bundles in
`test-results/server-unit-shards`, add `--shards test-results/server-unit-shards`
to build a state file for a later checkout. The full-run replay rejects
partial bundles.

To reproduce the live planner with a validated main map in
`test-results/test-impact/state.json`, run from a clean checkout.

```sh
GITHUB_SHA=$(git rev-parse HEAD) IMPACT_BASE=$(git rev-parse HEAD^) SERVER_UNIT_SHARD_TOTAL=4 node scripts/server-unit-impact.mjs plan
```

## File and directory discovery

The existing isolated Vitest coverage workers observe Node file reads, read
streams, and directory enumeration. The journal retains repository-relative
paths in Git, never contents. A changed file matches a previous reader.
Adding or removing a child matches a directory listing. Editing the contents
of an existing child alone leaves its parent's listing unchanged.

Each isolated worker adds a Node preload to its inherited `NODE_OPTIONS`.
Descendants, including Node tools run through a shell, record reads and their
entry script in a private temporary directory. The worker collects these paths
at suite completion and restores its environment. A child exiting with an
error can still contribute evidence. Non-Node tools, processes replacing their
environment, detached or forcibly terminated children, direct file descriptor
operations and untracked artifacts can escape observation. The first main
observation with the preload seeds child dependencies for later predictions.

## Integration and browser shadow experiment

On the first attempt of a non-documentation pull request or push, production
regression publishes `regression-shadow-plan` alongside the existing runners.
A separate job compares that frozen plan against the same run's PostgreSQL
integration, workspace database and two Playwright edition reports. Neither
job is a dependency of inventory or readiness. All existing tests, mandatory
journeys and retry policies retain their current behavior. Reruns can reuse
old bundles, so the experiment skips them.

The dependency plan includes transitive imports and the largest budget plan.
The nested 20%, 15%, 10% and 5% plans use the existing ranker with static
distance and path terms. Integration uses historical fork durations, browser
uses per-edition journey weights and workspace DB uses equal file weights.
Changed files, direct importers, Tier 1, workspace tests in touched packages,
identity and provider journeys, and browser product mappings can exceed
those targets. Browser mappings approximate calls across the HTTP boundary.
The experiment has no runtime traces for these lanes. Unknown comparison
bases, deleted inputs, migrations and changes outside supported roots retain
full coverage. Changes to the browser harness retain both browser suites.

Download `regression-shadow-comparison` for the per-lane results. Unmeasured
lanes include the reason. A partial integration reference cannot establish
what happened to the omitted files. Vitest worker times include importing and executing each file. Playwright
times sum attempts. Both exclude job setup, image builds and parallel scheduling. Measure time from workflow
creation to required readiness separately. Workspace DB has no separate retry
feed. A retry-only pass, an unchanged full run or a run without failures adds
no evidence of regression detection. Compare distinct real regressions and
representative mutations before considering a live change.
