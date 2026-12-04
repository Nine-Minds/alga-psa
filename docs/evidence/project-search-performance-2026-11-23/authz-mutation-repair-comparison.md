# Exclusion search comparison for project mutation repair

This run checks that the task and status authorization repair did not regress the existing exclusion-search path. The compared revisions retain the same project projection, comment authorization, PostgreSQL-parsed exclusion handling, and hidden-source confidentiality behavior:

- **Baseline:** `edbe15d6c918142fb8d63a7151816d3e54df0dfe`, the published PR branch immediately before the mutation repair. It already contains the exclusion parser, projection, selective authorization, and confidentiality repairs.
- **Repaired head:** `e7828fe5340425a65a7f4a3c3b4e78035267dd8f`, task/checklist effective-update authorization, tenant-scoped project-status association validation, behavioral regressions, and a generalized benchmark assertion. Search implementation is unchanged between these revisions.

This is a same-path before/after regression comparison, not a claim that the mutation repair speeds up search. The original positive-search benchmark remains in `baseline.json` and `repaired-head.json`; this comparison adds actual exclusion queries.

## Fixture, policy, and inputs

Both runs used the same isolated `project_search_test` PostgreSQL database, settings, migration schema, fixture generator, authorization bundle rule, and benchmark procedure. Each test run creates its synthetic data and bundle in a transaction which is rolled back afterward. The first run was baseline, then the repaired head. No shared QA data or grants were changed.

The main comparison uses 10,000 projects and 40,000 indexed rows: one project, phase, task, and task-comment index entry per project. Half the projects belong to the selected client allowed by a real database-backed `project:read` bundle rule; half belong to a denied client. The policy redacts `projects.description` and `project_tasks.description` for both groups. Every fourth project has the visible term `commonamber` in its project name; one allowed project contains `rarezircon`; no indexed source contains `nevermatchingtoken`. Every third project description contains `hiddenamber`, which is hidden by the active project-description redaction. This gives the negated term real hidden matches while leaving it out of the effective readable projection.

The exact searches passed to `searchProjectListIds` were:

- Positive control: `commonamber`
- Positive control: `rarezircon`
- Positive control: `nevermatchingtoken`
- Mixed positive and exclusion: `commonamber -hiddenamber`
- Exclusion-only: `-hiddenamber`

The mixed query returns 2,500 allowed projects: `hiddenamber` cannot remove projects based on redacted descriptions. The exclusion-only query returns all 5,000 allowed projects for the same reason. The action still evaluates authorization for candidates, and denied projects never appear. These counts were identical at baseline and repaired head.

## Reproduction

Provision the disposable PostgreSQL database using the **Disposable PostgreSQL setup** section in [`README.md`](./README.md). It uses a loopback-only PostgreSQL 15 container, local trust authentication, and repository migrations; it does not start an app server. Keep PostgreSQL settings unchanged between runs.

From the repository root, run the baseline with the harness copied from the repaired checkout so the query set and fixture generator are byte-for-byte the same:

```sh
REPO_ROOT=$(git rev-parse --show-toplevel)
git worktree add --detach /tmp/project-search-authz-baseline \
  edbe15d6c918142fb8d63a7151816d3e54df0dfe
cp "$REPO_ROOT/packages/projects/src/actions/projectActions.searchPerformance.db.test.ts" \
  /tmp/project-search-authz-baseline/packages/projects/src/actions/
ln -s "$REPO_ROOT/node_modules" /tmp/project-search-authz-baseline/node_modules
cd /tmp/project-search-authz-baseline/server
PROJECT_SEARCH_BENCHMARK=1 PROJECT_SEARCH_BENCHMARK_PROJECTS=10000 \
PROJECT_SEARCH_BENCHMARK_OUTPUT="$REPO_ROOT/docs/evidence/project-search-performance-2026-11-23/authz-baseline-10000.json" \
REQUIRE_DB=1 TEST_DB_NAME=project_search_test DB_HOST=127.0.0.1 DB_PORT=55843 \
DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=bench-local DB_NAME_SERVER=project_search_test \
DB_USER_SERVER=postgres DB_PASSWORD_SERVER=bench-local SECRET_READ_CHAIN=env \
npx vitest run --config vitest.workspace-db.config.ts \
  ../packages/projects/src/actions/projectActions.searchPerformance.db.test.ts
cd "$REPO_ROOT"
git worktree remove --force /tmp/project-search-authz-baseline
```

Run the same harness at the repaired head:

```sh
cd "$REPO_ROOT/server"
PROJECT_SEARCH_BENCHMARK=1 PROJECT_SEARCH_BENCHMARK_PROJECTS=10000 \
PROJECT_SEARCH_BENCHMARK_OUTPUT="$REPO_ROOT/docs/evidence/project-search-performance-2026-11-23/authz-repaired-head-10000.json" \
REQUIRE_DB=1 TEST_DB_NAME=project_search_test DB_HOST=127.0.0.1 DB_PORT=55843 \
DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=bench-local DB_NAME_SERVER=project_search_test \
DB_USER_SERVER=postgres DB_PASSWORD_SERVER=bench-local SECRET_READ_CHAIN=env \
npx vitest run --config vitest.workspace-db.config.ts \
  ../packages/projects/src/actions/projectActions.searchPerformance.db.test.ts
cd "$REPO_ROOT"
```

The output JSON records the exact revision, data volume and decision distribution, all three end-to-end action samples per search, database statement samples, and `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans for the statements captured from each real action. The end-to-end action measurement includes the actual `createProjectReadAuthorizer`, authorization kernel, builtin provider, and database-backed bundle provider. The separate full-tenant authorization sweep is diagnostic and is not added to action timings.

## Results

All times are milliseconds; each action cell has three measured warm-cache repetitions and the median. The current revision's change from baseline is shown in parentheses.

| Search | Baseline action median | Repaired-head action median | Results per run |
| --- | ---: | ---: | ---: |
| `commonamber` | 1,387.7 | 1,391.3 (+0.3%) | 2,500 |
| `rarezircon` | 265.2 | 267.4 (+0.8%) | 1 |
| `nevermatchingtoken` | 152.9 | 153.4 (+0.3%) | 0 |
| `commonamber -hiddenamber` | 5,064.0 | 4,902.0 (-3.2%) | 2,500 |
| `-hiddenamber` | 4,771.9 | 4,748.5 (-0.5%) | 5,000 |

Both exclusion queries take several seconds at 10,000 projects because negation requires broad candidate discovery and actual per-project authorization; no hidden-field candidate is allowed to become a result without matching the effective projected fields. The same behavior and scale were present at the baseline. The measured change is below the dossier's substantial-regression threshold of both more than 2x and more than 100 ms. No exclusion path is left unmeasured.

The run used PostgreSQL 15.19 with `shared_buffers=128MB`, `work_mem=4MB`, `effective_cache_size=4GB`, `random_page_cost=4`, and English text search. One action warmup per term preceded three timed action calls. The warmups and earlier queries warmed PostgreSQL shared buffers and host page cache; PostgreSQL was not restarted between baseline and repaired head. This is not a cold-cache run. Three samples are enough to expose multi-second costs but not to estimate p95 or eliminate normal host jitter. The corpus is deterministic and structurally varied across four index types, but it is synthetic and uniform rather than a production tenant export. It supports a 10,000-project scale comparison; it does not predict every tenant's data distribution or latency.

The larger run exceeds the existing 2,500-project minimum fixture and is the retained exclusion comparison because both artifacts record the exact published code revision pair above.
