# Server unit test selection experiment

GitHub Actions runs the usual full server unit suite. The optional steps at the end of
`server-unit-complete` estimate which tests could have caught the same failures. No
prediction controls a required check. The CLI runs under Node 22 with the existing
workspace dependencies.

## Preview a committed change

Run from the repository root with the candidate checked out and a clean working tree.

```sh
node scripts/test-impact.mjs --base HEAD^
```

This preview uses files still present from the committed server unit timing sample.
It can miss new tests. CI takes its inventory from Vitest collection. For a local
comparison with full-run evidence, put each server unit shard artifact from this
checkout in its own subdirectory under test-results/server-unit-shards. The default
output directory is test-results/test-impact.

```sh
node scripts/test-impact.mjs --base HEAD^ --shards test-results/server-unit-shards
```

To reuse the resulting map on a **later** candidate, supply
`--state test-results/test-impact/state.json`. The map must come from the base or an
ancestor of the base, and never from the revision being predicted. Actions caches
only main push observations and checks ancestry within the fetched history.
A missing or unrelated map gives a cold start. The cache is disposable and
concurrent main runs can lose recent failure history.

## How to read the results

The job summary and the server-unit-impact artifact compare these strategies.

- **imports** follows reverse imports from the Git diff through tracked files using
  TypeScript resolution and root/server aliases. Computed imports and Vitest-only
  aliases can escape this graph.
- **runtime** selects prior tests with executed V8 code in changed files, including
  module initialization. **union** combines those observations and static imports.
- **combined** keeps changed tests, prior named function hits and tests that failed
  alongside previously touched files. It ranks remaining candidates by import
  distance, file execution, name overlap and optional model scores, discounting
  expensive tests. Named function matches are approximate, especially for
  anonymous functions and duplicate names. History keeps the last 50 observed
  main runs with final assertion failures. These are associations, not causal labels.
- All plans include changed test files. Missing diffs and certain shared configuration
  changes select everything. Unknown dependencies can still produce empty selections.

The combined plan defaults to a soft budget of 20% of estimated fork time.
Use `--fraction 0.4` to try 40%. Mandatory selections can exceed the budget.
The budget and weights are experimental. The prediction uses committed historical
durations and is written before the CLI reads candidate results or V8 observations.

The opt-in local `--jev` experiment requires TYPESAFE_API_KEY. It sends up to
30 changed paths with function names and up to 100 candidate test paths to
TypeSafe. Use it only with data approved for that service. It scores a shortlist
of lexical and dependency matches. Its separate result is conditional on this
shortlist. CI does not enable model calls.

## Measuring the tradeoff

Use prediction.json for per-test evidence and selected paths. Pair it with
observation.json for actual worker time, missed failing files and the change-level
detection result. Compare the same revisions across strategies. Count a failure
as detected when any selected file had a final failing assertion. Runs without
final assertion failures have no detection label. Retry-only passes are recorded
separately. Missing reports or incomplete timings and runtime journals prevent
publication of a new baseline. Inspect failed shadow steps for missing observations.

For each strategy, divide detected failing revisions by all evaluated failing
revisions. Review those failures for flaky or pre-existing failures, count missing
observations, and separate cold starts and full fallbacks. Sum selected worker
milliseconds and divide by total worker milliseconds across the same runs. This
measures fork occupancy and excludes installation, builds, coverage merge and
queue time. It cannot establish real billing savings or end-to-end latency.

Keep full validation while collecting evidence. Before using a subset as a gate,
review misses by severity, measure complete job costs, and update execution,
inventory and readiness verification to check the selected manifest. Retain an
independent full-run sample to detect drift.
