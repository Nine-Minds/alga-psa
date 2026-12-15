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
The PR comparison and cache lookup use the tested merge commit's first parent
when the second parent matches the PR head. This excludes unrelated changes
that reached main since the PR event was created.
A missing or unrelated map gives a cold start. The cache is disposable and
concurrent main runs can lose recent failure history.

## How to read the results

The job summary and the server-unit-impact artifact compare these strategies.

- **imports** follows reverse imports from the Git diff through tracked files using
  TypeScript resolution and root/server aliases. Computed imports and Vitest-only
  aliases can escape this graph.
- **runtime** selects prior tests with executed V8 code in changed files, including
  module initialization.
- **inputs** uses prior reads of tracked files and directory listings, including
  recursive scans. **union** combines input, runtime and static import evidence.
- **combined** is the default shadow plan. It keeps changed tests, input
  matches, prior named function hits and tests that failed alongside previously
  touched files. It also keeps at least one known runtime consumer of each
  changed module. It reuses protected tests first, then favors shorter import
  distance and lower worker cost. This covers changes to top-level constants
  with no named function match. It ranks remaining candidates by import
  distance, file execution, name overlap and optional model scores, discounting
  expensive tests. Named function matches are approximate, especially for
  anonymous functions and duplicate names. History keeps the last 50 observed
  main runs with final assertion failures. These are associations, not causal labels.
- **runtimeFloor** is the historical name for the promoted plan.
  **combinedWithoutFloor** isolates the cost and detection benefit of the
  runtime minimum. **combinedWithoutChildren** drops subprocess reads and
  **combinedWithoutInputs** drops all file and directory matches. Each control
  recomputes its remaining budget and runtime minimum independently.
- All plans include changed test files. Missing diffs and certain shared configuration
  changes select everything. Unknown dependencies can still produce empty selections.

The combined plan defaults to a soft budget of 20% of estimated fork time.
Use `--fraction 0.4` to try 40%. Mandatory selections can exceed the budget.
The budget and weights are experimental. The prediction uses committed historical
durations, then prior observed times for tests absent from that sample. A test
missing both receives the sample median. The CLI writes predictions before it
reads candidate results or V8 observations.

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

Existing caches remain usable. The first main run with tracing seeds the input
map for subsequent runs. Broad contract tests can legitimately match thousands
of files. Jev never scores these mandatory matches and receives no input map.

See the [independent mutation experiment](../../tools/mutation/README.md#mutation-experiment-for-test-selection)
for reproducible comparisons against deliberately changed behavior.

## Jev shadow comparison

The separate **Jev test impact shadow** workflow runs after completed production
regression runs on main and same-repository PRs, including failures. It uses
default-branch code to read the prediction artifact. Only the scoring step has
access to TYPESAFE_API_KEY. Forks are excluded. A model failure appears in that
workflow and cannot block the original checks or change what they execute.

Each eligible comparison sends TypeSafe up to 30 changed file paths with up to
15 function identifiers each, plus up to 100 candidate test paths in batches
of ten. Candidates include three hints about earlier execution, import
distance and reads in a changed directory. The payload excludes file contents,
raw read paths, test results and timings.

The shortlist alternates among nearby readers, importers, prior runtime
consumers and name matches across directories. Distinctive terms get more
weight than common ones. Ties are deterministic for a given change. A nearby
read alone is only a retrieval hint. Exact matches and other mandatory tests
are protected from model filtering and excluded from scoring. Full-selection
runs and empty shortlists make no model calls.

The summary reports how many failing files reached the shortlist, including
how many the combined plan missed. An omitted file never received a vote.
Evaluate these counts separately from whether the model recognized a failure.

Compare the four plans in the job summary and jev-impact artifact.

- **combined** is the original model-free plan.
- **shortlistControl** keeps the evidence-backed portion of combined and adds
  every shortlisted test. It isolates the effect of limiting the candidate pool.
- **jevFiltered** keeps that same evidence-backed portion and adds shortlisted
  tests scoring at least 0.5. Compare it with shortlistControl to measure Jev's
  incremental effect. The threshold is experimental.
- **jevRanked** adds five times each relevance score to the original ranking
  before applying the same worker time budget.

The report stores model versions, scores, request count, tokens and elapsed time.
After scoring, it reads the matching observation for failures and per-file worker
times. Reports predating per-file observations are explicitly marked estimated.
Replay a completed run with its numeric ID from the Actions workflow page or
with `gh workflow run jev-impact.yml --ref main -f run_id=RUN_ID`. The named
attempt must still have its impact artifact. The local CLI's optional `--jev`
uses the same shortlist and requires TYPESAFE_API_KEY.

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
