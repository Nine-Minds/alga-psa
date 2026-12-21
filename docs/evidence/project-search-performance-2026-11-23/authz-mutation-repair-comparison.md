# Exclusion-search performance and confidentiality comparison

This comparison measures the actual `searchProjectListIds` action and its record authorization against the original stored-vector search implementation. It then applies confidentiality assertions only to the repaired head. This separates baseline performance observations from claims that the original search path is confidential.

## Revisions

- **Original stored-vector baseline:** `0b01336f9631253be710c2fae29dff06ec2d156f`, the baseline identified by the existing [benchmark guide](./README.md). It predates the selective candidate lookup and projected matching path.
- **Repaired head:** `504fa505dffb2fd3aca839bd8a998905c74ab326`, with PostgreSQL-parsed exclusion detection, confidentiality projection, selective candidate authorization, and the task/checklist and status authorization repairs.

The baseline harness records raw results but makes no confidentiality assertions. The head harness asserts the expected hidden-field behavior. The current head also passes the separate nine-case PostgreSQL search-redaction suite, which mutates hidden source/index values and verifies result membership remains confidential.

## Fixture, policy, and exact search inputs

Both revisions use the same isolated `project_search_test` database, schema, fixture generator, authorization bundle rule, query list, and measurement procedure. Each harness run seeds its own synthetic tenant, projects, index rows, and bundle within a rolled-back transaction. The baseline ran first; the repaired head ran second. No shared QA data or grants were changed.

The comparison contains 10,000 projects and 40,000 search-index rows: one project, phase, task, and task-comment row per project. Half of projects belong to the selected client allowed by a real database-backed `project:read` `selected_clients` bundle rule; half belong to a denied client. The policy redacts `projects.description` and `project_tasks.description` for both groups. Every fourth project name contains `commonamber`; one allowed project name contains `rarezircon`; `nevermatchingtoken` is absent. Every third project has `hiddenamber` in its project description and corresponding project index row, so it is present in the stored vector but absent from the allowed user's effective projected fields.

The exact action inputs were:

- `commonamber`
- `rarezircon`
- `nevermatchingtoken`
- `commonamber -hiddenamber`
- `-hiddenamber`

The head must return 2,500 authorized projects for `commonamber -hiddenamber` and 5,000 for `-hiddenamber`: negation cannot use a redacted description to exclude a project. Denied projects must not appear. These are head assertions only. Baseline result counts are retained as observations and are not interpreted as confidentiality evidence.

## Reproduction

Provision the disposable PostgreSQL database using the **Disposable PostgreSQL setup** section in [`README.md`](./README.md). It uses a loopback-only PostgreSQL 15 container, local trust authentication, and repository migrations. It does not start an app server. Preserve its PostgreSQL settings for both runs.

From the repository root, run the baseline with the current harness copied into its worktree. This keeps fixture generation and query inputs identical while running the baseline action implementation:

```sh
REPO_ROOT=$(git rev-parse --show-toplevel)
git worktree add --detach /tmp/project-search-original-baseline \
  0b01336f9631253be710c2fae29dff06ec2d156f
cp "$REPO_ROOT/packages/projects/src/actions/projectActions.searchPerformance.db.test.ts" \
  /tmp/project-search-original-baseline/packages/projects/src/actions/
ln -s "$REPO_ROOT/node_modules" /tmp/project-search-original-baseline/node_modules
cd /tmp/project-search-original-baseline/server
PROJECT_SEARCH_BENCHMARK=1 PROJECT_SEARCH_BENCHMARK_PROJECTS=10000 \
PROJECT_SEARCH_BENCHMARK_OUTPUT="$REPO_ROOT/docs/evidence/project-search-performance-2026-11-23/authz-original-baseline-10000.json" \
REQUIRE_DB=1 TEST_DB_NAME=project_search_test DB_HOST=127.0.0.1 DB_PORT=55843 \
DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=bench-local DB_NAME_SERVER=project_search_test \
DB_USER_SERVER=postgres DB_PASSWORD_SERVER=bench-local SECRET_READ_CHAIN=env \
npx vitest run --config vitest.workspace-db.config.ts \
  ../packages/projects/src/actions/projectActions.searchPerformance.db.test.ts
cd "$REPO_ROOT"
git worktree remove --force /tmp/project-search-original-baseline
```

Run the same harness on the repaired head:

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

Both output files include the exact action inputs, revision, data volume, authorization decision distribution, three end-to-end timings per query, SQL statement timings, PostgreSQL settings/indexes, and captured `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plans. Action timings include the real `createProjectReadAuthorizer`, authorization kernel, builtin provider, and database-backed bundle provider. The separate full-tenant authorization sweep is diagnostic and excluded from action timings.

## Results

Times are milliseconds. Each action value is the median of three measured end-to-end calls after one warmup. Percentages compare repaired head to original baseline.

| Search | Original baseline | Repaired head | Change | Result counts (baseline / head) |
| --- | ---: | ---: | ---: | ---: |
| `commonamber` | 9,665.0 | 1,433.7 | 6.7x faster | 2,500 / 2,500 |
| `rarezircon` | 143.5 | 266.5 | +86% (+123.0 ms) | 1 / 1 |
| `nevermatchingtoken` | 157.0 | 154.3 | -2% | 0 / 0 |
| `commonamber -hiddenamber` | 9,659.8 | 4,927.4 | 49% faster | 2,500 / 2,500 |
| `-hiddenamber` | 37,823.8 | 4,784.4 | 7.9x faster | 5,000 / 5,000 |

The stored-vector baseline makes broad exclusion queries especially expensive: exclusion-only took 37.8 seconds end to end, with 33.2 seconds in its measured database statement. The repaired head's exclusion-only action took 4.78 seconds (419 ms measured database statements plus real authorization and action overhead). Mixed exclusion took 4.93 seconds at head versus 9.66 seconds at baseline. For this regression repair, those head timings are acceptable relative to the identified original path: exclusion-only is 7.9x faster and mixed exclusion is about 2x faster. As an absolute user-latency target, 4.8–4.9 seconds is still a material wait and cannot be called acceptable without a product SLA; it is not an interactive-latency guarantee. There is no substantial exclusion regression versus the original baseline to repair. The rare positive query is 1.86x slower and 123.0 ms higher, below the dossier's substantial-regression criterion (both more than 2x and more than 100 ms); the common positive query is over six times faster.

Baseline result counts are listed only to make the action outputs reproducible. They are not used to assert confidentiality. The repaired-head harness asserts that hidden terms do not reduce the authorized project counts, and the independent confidentiality suite passes all nine PostgreSQL cases, including changed hidden source/index values. The real authorization distribution in each benchmark was 5,000 allowed and 5,000 denied projects, with redactions present in both groups.

## Measurement limits

The database was PostgreSQL 15.19 with `shared_buffers=128MB`, `work_mem=4MB`, `effective_cache_size=4GB`, `random_page_cost=4`, and English text search. The baseline ran before the head without restarting PostgreSQL. Each query had one warmup and three timed action repetitions; the database and host page cache were warm. These samples identify large multi-second differences but do not estimate p95 or cold-cache behavior.

The 10,000-project/40,000-row corpus is synthetic and uniform, with one phase/task/comment row per project. It is a useful scale test for ordinary medium-to-large tenants, not a production distribution or latency prediction. In particular, the broad exclusion-only input intentionally matches nearly every authorized project after redacted fields are removed, so it exercises close to the maximum result and authorization work. The head latency remains a known limitation even though it is much faster than the original stored-vector path.
