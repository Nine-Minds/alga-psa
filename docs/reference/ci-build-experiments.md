# CI build experiments

Use **Actions → CI build experiments → Run workflow** on a trusted revision.
The workflow is manual and read-only. It leaves required CI and the production
Webpack build unchanged. It publishes only measurement JSON, with a 30-day
retention period. No candidate image, application output or compiler cache
is shared with other jobs.

## Replay scheduling changes

Select `replay-only` and provide space-separated run IDs. The equivalent local
command uses the current GitHub repository and a signed-in GitHub CLI.

```sh
node scripts/ci-benchmark.mjs 49749825620 49953686289 > schedules.json
```

Use a contiguous sample of successful first-attempt production runs with all
11 browser lanes. Include both full and Tier-1 integration runs. Report failed
and cancelled runs separately. Each row identifies its run, event, head SHA and
suite. Runner seconds sum the successful jobs, including diagnostics. Wall time
starts at workflow creation and ends at required readiness.

The replay compares each schedule with its own observed run. It holds unrelated
jobs and the inventory and readiness tail fixed. The first scenario overlaps
Tier-1 verifier checkout and installation with the shards while retaining all
independent collection and reconciliation. The second advances **every**
browser lane by four minutes. The third combines them. A compiler speedup can
be absorbed by service builds and transfers, so the second scenario is a target
for the entire browser workflow. All modeled values are estimates.

## Measure the compiler

Select `enterprise` or `community`. Run IDs are optional. One disposable
Ubuntu runner installs dependencies and runs the production recipe once.
The timed Webpack phase is the control. On that checkout the experiment
then runs Turbopack cold, with a local cache, and after a controlled edit
to the health route. Between builds only the Turbopack compiler cache carries
over from the previous Next output. The final probe restores the source.
There is no runner persistence between workflow runs. The replay and Webpack
control upload separately before the candidate starts. The candidate logs
available memory, swap and disk every ten seconds. Once per second the
supervisor checks the available disk and combined available RAM and swap.
It stops the candidate if either drops below 2 GiB to leave room for the
runner to report the failure. This guard cannot prevent sudden host shutdowns.

The comparison requires matching logical route inventories, emitted route
files, nonempty server traces, and a new marker in emitted server code after
the edit. A failed trial blocks comparison and retains earlier measurements
when available. Caches are measured on disk. The compiler phase excludes
dependency installation, image packaging, transfer and test execution.

Treat the result as a screening experiment. Webpack runs first, so the OS
page cache may favor later builds. Before rollout, repeat on both editions
with representative changes and cold controls. Check real image identities,
all test and journey identities, failure detection, runner cost and actual
time to required readiness. Keep full audits and the existing selectors until
there is evidence for comparable regression detection and more than 10%
end-to-end improvement. A successful compiler trial alone cannot authorize
shipping an image.
