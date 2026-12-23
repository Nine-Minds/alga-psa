# Test Metrics Sheet

CI appends one row per test run to a shared Google Sheet, so you can watch
pass rates and coverage move over time instead of opening individual Actions
runs. `scripts/record-test-metrics.mjs` does the recording, and also writes
the same numbers as a table on the Actions run summary page. The writer reports errors with a nonzero exit; current workflow recording steps
use `continue-on-error`, keeping reporting availability separate from required
execution gates. Without Google credentials, the writer still produces its job
summary and skips the external write.

Transient header reads (HTTP 429/500/502/503/504 or transport failures) have four
attempts, each with a 30-second timeout and exponential backoff with jitter.
Persistent failures remain visible. Writes are attempted once: retrying an
append after an uncertain response could duplicate rows. This follows Google's
[Sheets error guidance](https://developers.google.com/workspace/sheets/api/troubleshoot-api-errors).

## Which runs record

| Suite label | Workflow | Recording condition |
|---|---|---|
| `unit-coverage` | `unit-tests.yml` | Always after the coverage job's steps, including PR runs. The `coverage_by_dir` breakdown is written only for pushes to `main` |
| `integration-tier1` | `integration-tests.yml` | Selected integration lane on push |
| `integration-full` | `integration-tests.yml` | Selected full integration lane |
| `infrastructure-full` | `integration-tests.yml` | Selected full infrastructure lane |
| Browser readiness | `e2e-fresh-install-tests.yaml` | In each edition's `browser-evidence` job (`Production browser (<edition>)`), once every browser shard's installation setup succeeded, including failed or partial browser execution; excluded under ACT |

Credentials must be available for an external write; fork PRs generally cannot
access them. Unit and integration recording use `always()` so failed or incomplete
execution can remain visible. This cannot guarantee a row after a hard runner
termination or a reporting outage. Missing data must not be interpreted as a
passing run. Browser reporting still requires successful installation setup;
its absence after setup failure is not browser success.

The integration and infrastructure suites run in separate jobs. Their reports
and execution gates remain authoritative independently of Sheets availability.

## Column schema

The production browser runner also writes
`e2e-tests/execution-evidence/metrics.json` (schema version 2), retained by the
existing Playwright diagnostics upload. It records each required journey's
file/project/title identity, first attempt, retry count, attempt statuses,
edition and lane outcome. Missing execution stays incomplete; retry-only passes
stay failed. It omits raw error and attachment payloads. In CI, `artifactManifest`
identifies the candidate build archives whose bytes were verified before loading,
and the inspected loaded image IDs. It binds the revision, edition, run and attempt
and covers candidate-built archives only. It does not attest registry publication,
deployed artifacts or release readiness. Native runs without a configured manifest
retain null; a configured missing or invalid manifest makes metrics incomplete.

`scripts/record-browser-metrics.mjs` consumes this artifact through
`TEST_METRICS_BROWSER`. Each browser shard writes metrics for its own share of
the journeys; the per-edition `browser-evidence` job recomputes the metrics
from every shard's raw report (`scripts/merge-browser-shards.mjs`) and
invokes the recorder on that merged document, so one `run` row and one set of
`journey` rows per edition reach the tab, as before the journeys were sharded.
With the existing Google metrics credentials it appends
to `browser_readiness`; without them it still writes a job summary. Live tab
creation and readback must be verified on the next candidate.

The tab uses schema version 2. `row_kind=run` carries collected/executed totals
once; `row_kind=journey` carries file/project/title identity, required/observed
flags, outcome, first attempt and retry count. Both carry edition, full tested
SHA, lane status and run URL. The appended `run_kind` and `event_name` columns
(S:T) distinguish PR, main, nightly, branch, manual and local runs using the same
classification as standard metrics. Columns U:Y append `project_id`, `run_id`,
`run_attempt`, `authentication` and `server_lifecycle`, preserving the existing
A:T order. Project IDs distinguish projects with the same display name; run attempts
distinguish reruns of the same GitHub run. Missing optional metadata stays blank;
historical rows without a category remain unclassified. Incomplete runs retain
their triggering event so they remain visible in the corresponding trend. Missing, stale or wrong-edition evidence produces
an incomplete run row with unknown counts blank. Filter by `row_kind` before
aggregating. A PR's tested SHA may be GitHub's merge commit, rather than its
branch head; mismatches are rejected. The run row carries the validated CI artifact
manifest; journey rows reference the same run and attempt. `--dry-run` prints rows
without accessing Google.

Rows land on the `metrics` tab. The script writes the header row on first use.
For an older schema, it verifies every existing heading and appends only the
missing suffix. A reordered or renamed managed heading stops the write instead
of putting values under the wrong columns. User-added trailing columns are
preserved when all managed headings match.

| Column | Meaning |
|---|---|
| `timestamp_utc` | ISO timestamp when the row was recorded |
| `suite` | label from the table above |
| `branch`, `commit` | ref name and short SHA of the tested commit |
| `passed`, `failed`, `skipped`, `todo`, `total` | test counts from the vitest JSON report |
| `pass_pct` | `passed / (passed + failed)` × 100; skipped tests do not count against it. Blank on partial runs |
| `lines_pct`, `statements_pct`, `branches_pct`, `functions_pct` | coverage totals; blank for suites that run without coverage |
| `duration_s` | wall-clock test time |
| `run_url` | link back to the Actions run |
| `executed` | `passed + failed` — how many tests actually ran |
| `run_status` | `complete` or `partial` (see below); blank when the run recorded coverage only |
| `files_measured`, `files_total` | source files in the coverage report vs. on disk; blank without coverage |
| `schema_version` | `2` for versioned rows; historical blank values are unversioned |
| `run_kind` | `pr`, `main`, `branch`, `nightly`, `manual`, `local`, or `other`, derived from the triggering event |
| `event_name` | original GitHub event name; blank for local invocations |
| `coverage_methodology` | `v8-loaded-files/source-inventory-v1` when a coverage report is present; otherwise blank |
| `expected_files`, `collected_tests` | declared file count and sum of collected assertion identities from current-revision execution evidence; blank when unavailable |
| `execution_gate_status` | reported lane gate: `passed`, `failed`, `incomplete`, or `unverified` when no execution evidence was requested |
| `tested_sha` | full GitHub tested SHA, or local evidence revision when available |

The four version fields occupy U:X on `metrics` and N:Q on
`coverage_by_dir`. All prior positions retain their meanings. The source
inventory v1 denominator includes `server/src`, `shared`, and each
`packages/*/src`, excluding generated/declaration/test files and the existing
build, migration, seed and double-underscore directories. EE and service source
roots are not comprehensively included; this is not whole-repository coverage.
Keep historical unversioned rows separate when interpreting methodology changes.
The event fields label recorded rows; they do not enable recording for workflows
whose metrics steps are currently excluded.

Execution counts, gate status and full SHA occupy Y:AB on `metrics`.
These summarize the producer's declared lane evidence, not the global release
gate. Unknown counts are blank; an unavailable evidence file is incomplete.
The existing `executed` column remains the raw passed-plus-failed assertion count.
Job summaries show the lane gate and collection counts before percentages.

### Separate execution views from percentage charts

The existing live `charts` and `chart_data` formulas were inspected on
2026-09-08: they query `metrics!A2:P` by suite only. They therefore mix run kinds
and do not read execution gate status or coverage methodology. These legacy
charts are historical percentages, not readiness evidence. For example, the
live integration summary showed 100% alongside 146 skipped tests.

Use separate `readiness_pr`, `readiness_main`, and `readiness_nightly` views.
The following formula was validated with synthetic rows in the approved
isolated workbook copy; it has not been applied to the original live workbook.
On each new view, set B1 to
the exact run kind (`pr`, `main`, or `nightly`) and put this spill formula in A3:

```gs
=QUERY(metrics!A:AB,"select A,B,AB,R,AA,Y,Z,Q,F,G,H,S,T,X,P where A is not null and U=2 and V='"&B1&"' order by A desc label A 'Timestamp',B 'Suite',AB 'Tested SHA',R 'Report status',AA 'Lane gate',Y 'Expected files',Z 'Collected tests',Q 'Executed tests',F 'Failed',G 'Skipped',H 'TODO',S 'Measured files',T 'Source files',X 'Methodology',P 'Run URL'",1)
```

Keep all lane outcomes in these views. Filtering to passed rows would conceal
failed or incomplete executions. Blank gate/count fields mean unknown, not zero
or success. A passed lane is not the global production-readiness verdict;
consult the parent gate for the same tested SHA. Do not derive readiness from
`pass_pct`, or label a run ready solely because its legacy status is `complete`.

Keep unversioned history in its own view without inferring a run kind from the
branch name. A separate coverage trend must select one suite, one run kind,
schema version 2, and one exact `coverage_methodology`; show measured/source
file counts beside the percentage. Do not connect a trend line across method
versions or silently omit missing-run observations. A run cancelled before its
metrics step still requires external reconciliation to appear at all.

The `Reconcile browser metrics exports` workflow defines read-only reconciliation
after a `Production regression tests` run completes. Both entrypoints check out
maintained default-branch code. The automatic path reads current-attempt CE/EE
browser artifact manifests to identify the tested revision. ZIP reads are bounded
to one manifest member, without extracting or executing artifact code. Missing,
expired, stale, invalid or conflicting evidence leaves the revision unknown and
the report non-green; Sheets rows cannot supply the missing source identity.

For manual invocation, supply the run ID and full tested revision (the tested
merge commit for a PR).
It verifies GitHub run/attempt identities and reads the existing
`browser_readiness` rows for that run using the configured metrics credentials. It retains
a JSON artifact and step summary, including missing exports, pending work,
cancellations, stale attempts and conflicting identities. It does not write
to the workbook. A recorder step succeeding without configured credentials
can still leave a missing export; the report does not assume a network error.

Collection writes `browser-metric-collection.json` alongside the reconciliation
report. A failed collection remains a failed workflow, but retains its phase and
error code in the artifact, job summary and log. HTTP failures include the status;
a `sheet-row-limit-exceeded` failure includes the allocated grid row count and
configured limit (currently 500,000, bounding the index scan only). Empty
allocated rows count toward that limit. Reaching it means retention stopped
running or run volume outgrew the limit.
Diagnostics omit credentials, response bodies and upstream exception messages.
The collection status `collected` means evidence was fetched; only the subsequent
reconciliation decides whether the browser exports are complete.

To investigate a collection failure, inspect this diagnostic first. After landing
a diagnostic fix on the default branch, rerun the failed automatic reconciliation
while its source artifacts are retained. The existing one-argument collector
command also prints the new diagnostics, so historical workflow attempts can be
replayed; their older upload step may still expect only the reconciliation report.

In manual mode the revision is supplied by the operator. For PRs, the collector checks
that it is a two-parent merge containing the run's recorded head commit.
Historical run responses can contain the PR's current head/base metadata, so
those mutable fields cannot validate an older run's merge base. The parent
relationship is not independent proof of which tree the runner checked out;
use the original attempt-bound execution/build artifacts for that purpose.

The report distinguishes the browser export outcome from the overall browser
job outcome, which also includes later upgrade and Teams phases. An observed
metrics pass is not independent release or deployment verification. Empty or
incomplete journey identities cannot satisfy export completeness.

For an already collected JSON snapshot, run
`node scripts/reconcile-browser-metric-executions.mjs input.json report.json`.
Non-green results retain their report. The exit code follows the overall status:
`passed` and `not-required` exit 0; `lane-unsuccessful` also exits 0, since it
means the browser job itself failed, was skipped or was cancelled, which the
regression gate and the `gate_runs` tab already report, and its missing export
is expected rather than a reporting gap; `incomplete` exits 1. Each record
carries `blocking`: a record on an unsuccessful lane blocks only for export
anomalies (`export-attempted-but-missing`, `recorder-unsuccessful`,
`recorder-not-completed`, `duplicate-run-export`, `conflicting-export-identity`,
`invalid-row-kind`). A green lane with an unknown tested revision still blocks.
Before this policy (2026-10-09) every red browser lane also produced a failed
reconcile and a `workflow_health` row, which was 109 rows in nine days, nearly
all `tested-revision-unknown, artifact-missing, export-not-attempted`. The automatic
trigger requires this workflow and its scripts on the default branch; its live
credentialed execution has not yet been verified. Scorecard publication and
detection of workflows that were never created remain rollout work. This
observed-run report does not by itself close those requirements.

Validate these formulas and old readers with synthetic success, failure,
cancelled, missing, and retry-only cases in an approved isolated copy before
changing live charts. Existing A:P column positions retain their meanings;
widen formula ranges without reordering them.

### Index-filtered reads and `browser_readiness` retention

Reconciliation only ever looks at rows whose `run_url` names the run being
reconciled, across every attempt and both editions. The collector therefore reads
the tab in two phases: it scans `run_url` (column G) for the whole grid in
20,000-row chunks, then fetches only the matched rows plus row 1 for the header,
one `values:batchGet` range per run of adjacent rows. A single column stays cheap
far past any retained history, and the scan is exact — unlike a trailing window it
cannot miss a days-old run reconciled by hand. `collectionMetadata` records
`sheetReadStrategy: index-filtered`, the scanned `indexRowCount` and the
`matchedRowCount`; the collection diagnostics repeat both.

Reading the whole grid was what broke this workflow: it appends roughly 80 rows
per regression run and nothing deleted them, so the tab reached 19,091 rows and
every reconcile refused it with `sheet-row-limit-exceeded`. Raising that cap only
postpones the next failure and is not the fix.

The cap still has to cover what retention keeps. In November 2026 the tab grew by
about 4,000 rows a day and reached 263,963 rows with nothing yet past the window,
above the 200,000 cap of the time. A 90-day window archived in whole ISO weeks by
a weekly job peaks near 105 days of rows, about 420,000 at that volume, so the cap
is 500,000. In December 2026 that window alone held about 9 million cells, and with
`coverage_by_dir` it filled the workbook (see [Workbook retention](#workbook-retention)),
so the window is now 30 days, peaking near 45 days of rows.

The browser step of `Test metrics retention`
(`.github/workflows/test-metrics-retention.yml`) bounds the tab.
`scripts/browser-metrics-retention.mjs` keeps raw rows for a **30-day** window
measured by `timestamp_utc`, archiving only whole ISO weeks, so a week is
summarized exactly once and never in halves. For each archived week it appends one
row per week × edition × `run_kind` to `browser_readiness_weekly`, then deletes
the archived raw rows with `deleteDimension`, working bottom-up so row numbers
cannot shift mid-operation.

| Column | Meaning |
|---|---|
| `week` | ISO-8601 week of the archived rows, `YYYY-Www` |
| `edition`, `run_kind` | copied from the archived rows; `unknown` where the row predates the column |
| `runs` | archived `row_kind=run` rows |
| `passed`, `failed`, `incomplete` | archived run rows by `lane_status` |
| `journeys_with_retry` | archived journey rows with `retry_count` above zero |
| `median_collected`, `median_executed` | medians over the archived run rows; blank when no row carried a count |
| `archived_rows` | raw rows the summary replaced |
| `schema_version`, `summarized_at_utc` | `1`, and when the summary was written |

Dry run is the default, and manual dispatch defaults to it: the plan is printed
and nothing is written. Summary keys are `(week, edition, run_kind)`, read back
from `browser_readiness_weekly` before appending, so a re-run adds no duplicate;
deletion happens only after the append succeeds. Before deleting, the job re-reads
exactly the rows in each block and refuses unless every `timestamp_utc` still
matches the plan, so a concurrent append or hand edit cannot make it delete the
wrong rows. Rows inside the window, rows with an unreadable `timestamp_utc` and
allocated empty rows are never deleted — trim empty rows by hand in the Sheets UI,
because the index scan reads the grid's `rowCount`, which includes them.

A manual reconcile of a run older than the window reports the export status
`outside-retention` rather than `missing-export`, so an archived run does not read
as a real gap. It is still non-green: an absent export is never silently passed.
Without a collected run creation timestamp the stricter `missing-export` stands.

Both workflows end with an `if: failure()` step that records the failure on the
`workflow_health` tab (see [Workflow health and flaky tests](#workflow-health-and-flaky-tests)).
Reconcile had failed 175 times in a row before anyone noticed, because a
`workflow_run` failure shows up nowhere a reviewer looks.

Coverage percentages are only comparable while `coverage.include` in
`server/vitest.config.ts` stays the same; widening or narrowing it changes
the denominator and steps the totals on that day.

### Partial runs

`pass_pct` over a run that never reached most of its tests is arithmetic, not
information: on 2026-08-21 `infrastructure-full` executed 5 of its 354 tests and
recorded **100%**. The recorder marks a run `partial` when any
signal shows in the vitest JSON report:

- an assertion left in `pending` — vitest maps a test still in `run`/`queued`
  state there when the process is cut short, while an intentional `describe.skip`
  maps to `skipped` and `it.todo` to `todo`;
- fewer than half the collected tests executed (`MIN_EXECUTED_RATIO` in the
  recorder), which is what a dead bootstrap looks like;
- a suite failed without a failed assertion, indicating collection, setup or
  teardown failure. Successful sibling assertions cannot make that lifecycle
  successful;
- an execution manifest explicitly reports incomplete required execution.

The integration metrics steps set `TEST_METRICS_EXECUTION` to the runner's
execution evidence. Missing, unsupported, failed, or wrong-revision evidence
suppresses the percentage even if the raw Vitest assertions passed. This is a
reporting safeguard; the execution gate remains responsible for independently
reconciling the required identities and raw results.

Missing or malformed requested test reports also produce a partial row, with
blank test counts and pass percentage. A coverage report does not hide a
missing test report. Intentional coverage-only invocations omit
`TEST_METRICS_RESULTS` and retain blank execution status. Recording still
depends on the metrics step running; workflow cancellation before that step
requires an external reconciliation job to record the missing run.

`complete` describes this legacy report check, not release readiness. It does
not prove that every required test was discovered or that intentional skips
are acceptable. Required execution reconciliation must establish those facts.

Partial rows keep their raw counts but leave `pass_pct` blank, so no average or
trendline silently absorbs them. Three rows predate the check and still carry a
pass rate: 2026-08-12 and 2026-08-13 `integration-full` (377/1,587 and
111/1,564 executed) and 2026-08-21 `infrastructure-full` (5/354).

### Coverage methodology break, 2026-07-31

Coverage rows before and after **2026-07-31 17:46 UTC** are not comparable, and
nothing in the sheet marks the seam:

- `experimentalAstAwareRemapping: true` (commit `67b268ca55`) moved the line
  denominator from ~679k to ~216k, a 3.15x change with no code change behind it.
  Jul 30–31 interleave both regimes as branches rebased through.
- The `**/*.generated.ts` coverage exclusion (commit `0c46063429`) dropped the
  generated MCP registry — `server/src/lib/mcp` falls 58,903 lines to 13. That
  file had been inflating headline coverage by roughly 7 points; its removal is
  a correction, not a regression.

Any trendline crossing that date is wrong. Compare within one regime.

## Per-directory coverage

A `unit-coverage` run on a push to `main` also writes a breakdown to the
`coverage_by_dir` tab: one row per source directory per run, with covered/total
line counts alongside the percentages. PR, branch and manual runs record only
their `metrics` row (`recordsCoverageDetail` in `scripts/record-test-metrics.mjs`). Directories group at four path segments under
`server/src/lib` (each subtree there is a whole subsystem), three elsewhere
under `server/src`, and two for everything else — so `packages/billing`,
`shared/workflow`, and `server/src/lib/actions` are each one row.

Coverage measures `server/src/**`, `packages/*/src/**`, and `shared/**`
(`coverage.include` in `server/vitest.config.ts`; the patterns are absolute
because `allowExternal` switches matching to absolute paths). Read the rows
with two caveats:

- **Check `files_measured` against `files_total`.** The v8 provider's
  untested-file discovery never leaves `server/`, so package and shared files
  the suite never loads are missing from the report and their percentages read
  optimistic. `files_total` counts the directory's source files on disk;
  a gap between the two columns is unmeasured code, and a `0/N` row is a
  directory the suite never touches. `server/src` rows always measure
  completely.
- Directory percentages come from the server unit suite alone. A directory
  covered mainly by integration tests will read low here.

The same two counts roll up onto the `metrics` row as `files_measured` /
`files_total` (about 4,100 of 5,600 files at the time of writing), so the
headline percentage cannot be read as covering the whole tree without opening
the detail tab.

### Workbook retention

Google refuses any write that would take a spreadsheet past 20 million cells,
counted over every tab's allocated grid, filled or not. Nothing deleted rows
until November 2026: `coverage_by_dir` alone reached 711,367 rows (12 million
cells) and every append failed. A 90-day window on `coverage_by_dir` and
`browser_readiness` then filled the workbook again by December (about 9 million
cells each), and the other tabs still kept everything since June.

`Test metrics retention` (`.github/workflows/test-metrics-retention.yml`, weekly
on Sunday 06:10 UTC, plus manual dispatch) now bounds every tab the CI writes, in
three steps:

1. `scripts/test-metrics-retention.mjs` deletes rows past each tab's window. It
   runs first because a full workbook also refuses the weekly summaries the next
   step appends.
2. `scripts/browser-metrics-retention.mjs` archives `browser_readiness` into
   weekly summaries, then deletes the archived rows (see above).
3. `scripts/test-metrics-retention.mjs --headroom` fails the run if the workbook
   still holds more than 80% of the limit, a week or more before appends would
   start failing.

| Tab | Window | Why |
|---|---|---|
| `metrics` | 90 days | per-run totals; the trend source for every other tab |
| `coverage_by_dir` | 30 days | one row per directory per main push; totals stay on `metrics` |
| `gate_runs` | 90 days | one row per regression run |
| `i18n_locale_quality` | 30 days | one row per locale per run |
| `workflow_health` | 90 days | failures only |
| `flaky_tests` | 90 days | one weekly report |
| `browser_readiness_weekly` | 365 days | weekly summaries, aged from the end of their ISO week |
| `browser_readiness` | 30 days | archived to `browser_readiness_weekly` first |

Rows are aged by column A (`timestamp_utc`, `reported_at_utc` or `week`) and
deleted bottom-up with `deleteDimension`. Before deleting, the job re-reads the
rows in its plan and refuses if any changed. Rows with an unreadable timestamp
and allocated empty rows are never deleted. A tab not in the table is listed in
the log as unmanaged; delete it or give it a window. The log also lists every
tab's grid size, largest first.

A Sheets read quota is about 60 requests a minute per user, and the browser step
reads its tab in 5,000-row chunks, so a `429` waits (honouring `Retry-After`, else
5 s doubling to 60 s) and retries. A `429` write is retried too, because Google
refused it; any other failed write is not.

Dry run is the default, and manual dispatch defaults to it. A failed run is
recorded on the `workflow_health` tab.

```bash
node scripts/test-metrics-retention.mjs              # dry run: print every tab's plan
node scripts/test-metrics-retention.mjs --apply      # delete rows past each window
node scripts/test-metrics-retention.mjs --headroom   # fail above 80% of the cell limit
```

## Workflow health and flaky tests

Two tabs track CI maintenance in the same workbook, so nothing about CI health
lives in GitHub issues.

`workflow_health` gets one row per **failed** run of `Reconcile browser metrics
exports` and `Test metrics retention`
(`scripts/record-workflow-health.mjs`, run from each workflow's `if: failure()`
step): `timestamp_utc`, `workflow`, `conclusion`, `run_url`, `run_attempt`,
`event_name`, `revision`, then whatever the failing job's diagnostics carried:
`phase` and `code` from `browser-metric-collection.json`, `status` and the
distinct per-record `issues` from `browser-metric-reconciliation.json`. A green
run writes nothing, so the most recent row is the last failure and a gap after it
means the workflow recovered. A reconcile of a run whose browser lane failed or
was cancelled is `lane-unsuccessful`, which is green here; those failures belong
to `gate_runs`.

`flaky_tests` gets the weekly `Flaky test report` (`scripts/record-flaky-tests.mjs`):
one row per test per report with `reported_at_utc`, the ISO `week`, `window_days`,
`since`, `suite`, `test_id`, `jobs`, `main_occurrences`, `pr_occurrences`,
`occurrences`, `first_seen`, `last_seen` and the report run's id and URL. The
script reads the `report_run_id` column first and appends nothing for a run it
already recorded, so a re-run attempt cannot duplicate a week. An empty window
appends nothing.

Owners, status and fix PRs are tracked by hand in a tab of your own (for example
`flaky_test_owners`, keyed by `test_id`) and joined with a lookup; no script writes
to it, so nothing typed there is overwritten. Both tabs are created with their
header on first append, like every other tab here.

## Gate runs

The suite rows above describe one lane each, and a lane that stopped short
blanks its pass rate (see "Partial runs"). Neither says whether the candidate
passed the production regression gate, so a red `main` can hide behind suite
charts that read 100%.

`gate_runs` records that verdict: one row per `production-regression.yml` run,
appended by `scripts/record-gate-metrics.mjs` from the last step of the
`readiness` job (`if: always()`, `continue-on-error`), on every event. Columns:

| column | meaning |
|---|---|
| `timestamp_utc`, `run_kind`, `event_name`, `branch`, `commit`, `run_url`, `run_attempt` | as in `metrics`; `branch` is the PR head branch on pull requests |
| `gate_status` | `passed` or `failed` from `test-results/production-readiness/aggregate.json`; `missing` when the readiness step wrote no aggregate |
| `failed_lanes` | orchestrator jobs whose result was neither `success` nor `skipped`, as `lane:result` (for example `unit:failure, browser:cancelled`) |
| `failed_requirements` | aggregate `results` entries with status `failed` (artifact ids such as `server-unit-aggregate`) |
| `quarantined_requirements` | entries whose status starts with `quarantined` |
| `failure_count`, `failures` | the aggregate's failure list; `failures` is cut at 2,000 characters |
| `schema_version` | 1 |

`failed_lanes` comes from `toJSON(needs)`, so it is filled even when the
aggregate is missing. A cancelled run never reaches this step and writes no row,
the same as every other recorder here.

The `charts` tab carries a "Main gate" block (rows 8-14) with the weekly main
push count, red count and distinct red lanes for the last six ISO weeks. The
timestamps are ISO text, which `COUNTIFS` will not compare with `>=`, so the
counters use `SUMPRODUCT` with `TEXT(week,"yyyy-mm-dd")` bounds, for example
`=SUMPRODUCT((gate_runs!$B$2:$B="main")*(gate_runs!$A$2:$A>=TEXT(B9,"yyyy-mm-dd"))*(gate_runs!$A$2:$A<TEXT(B9+7,"yyyy-mm-dd"))*(gate_runs!$H$2:$H<>"passed"))`.
Formulas live only in the sheet; scripts never write them. The step also writes a one-line table to the run's job summary, so the
verdict and red lanes are visible without the sheet.

## One-time setup

1. In Google Cloud Console, create a service account (any project) and enable
   the **Google Sheets API** for that project. Create a JSON key for the
   account.
2. Create the spreadsheet and share it with the service account's
   `client_email` as an Editor.
3. In the GitHub repo, add:
   - secret `TEST_METRICS_GOOGLE_SA_KEY`: the key file's JSON content (raw or
     base64, both work)
   - repository variable `TEST_METRICS_SHEET_ID`: the id from the sheet URL
     (`docs.google.com/spreadsheets/d/<this part>/edit`)

Nothing else. The next recorded run creates the `metrics` tab and header row
if they are missing.

## Running it by hand

The script reads a vitest JSON report and an optional coverage summary:

```bash
cd server && npx vitest run src/test/unit \
  --coverage.enabled=true --coverage.reporter=json-summary \
  --reporter=default --reporter=json --outputFile.json=./test-results.json

TEST_METRICS_SUITE=unit-coverage \
TEST_METRICS_RESULTS=server/test-results.json \
TEST_METRICS_COVERAGE=server/coverage/coverage-summary.json \
node scripts/record-test-metrics.mjs --dry-run
```

`--dry-run` prints the row instead of sending it. To send for real, also set
`GOOGLE_SA_KEY` and `TEST_METRICS_SHEET_ID`.
