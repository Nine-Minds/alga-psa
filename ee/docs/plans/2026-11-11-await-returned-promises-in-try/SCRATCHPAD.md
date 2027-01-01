# Scratchpad: await returned promises inside try blocks

## Origin
- Found during S7 review (PR #4293, card pl-7e177ec5-S7). Fixed there for assets in 64f1132505 (getAssetDetailBundle, getAvailableAssetFacts) with a source-contract test in packages/assets/src/actions/assetAuthorization.contract.test.ts.
- Symptom: denied asset detail page showed generic "An error occurred. Please try again later." (server/src/app/msp/assets/[asset_id]/page.tsx catch-all) while the log showed "Permission denied: Cannot read assets".

## Scan
- AST scan (TypeScript compiler API, non-test .ts/.tsx under packages, server/src, ee/server/src, ee/packages, shared, services): async function -> return of a CallExpression inside try with catch/finally.
- 1,653 hits for any call; 43 match /transaction/i, 42 after excluding verifyTransactionJws (server/src/lib/iap/appStoreServer.ts:238, likely sync — verify).
- Syntactic scan cannot tell thenable from sync; that is why the guard should be typed if affordable.

## Constraints
- eslint.config.js runs without typed linting (comment: OOM on large workspace); type-aware rules are off.
- Facts from S7: tsc for server/ee-server OOMs even with 12 GB heap; package-level tsc is fine. Vitest runs from server/.
- Custom ESLint rules live in eslint-plugin-custom-rules/ (index.js exports rules; migration-filename.test.js shows rule test style).

## Notes
- This plan folder was drafted outside the repo (~/alga-plans/...); copy it into ee/docs/plans/ on the card's branch.

## Implementation on the Seattle branch

Wire Up passed in run `a56d63f7-647e-4375-9792-3589abea1aec`. During Draft Implementation, the existing `dev-server` returned HTTP 200 from `/api/readyz` with database and Redis ready. Draft Implementation started from `ecd1fe7b1a`. The earlier asset-detail and visibility-group fixes were already in its history.

| Historical inventory | Already awaited | Corrected here |
|---|---:|---:|
| Billing | 7 | 7 |
| Client portal | 0 | 11 |
| Clients | 0 | 4 |
| Tickets | 5 | 6 |
| Projects | 0 | 1 |
| Scheduling | 0 | 1 |
| Total | 12 | 30 |

The already-awaited sites are `addContractLine`, six contract-line service actions, and the five ticket Bento returns in the PRD. `verifyTransactionJws` returns a decoded payload synchronously.

The typed scan surfaced 60 additional promise return sites in 31 files across CE, EE, and shared code. Four downstream calls now run outside the handlers for authentication, validation, permission checking, and Gmail cursor recovery so downstream failures retain their own error handling. The Temporal appliance status reader now waits for the workflow result before closing the connection. Other changes await within the existing handlers, which continue to return mapped errors or defaults, log and rethrow, or wrap the error as before. The `withAuth` follow-up is recorded next to `actionError` in `packages/ui/src/lib/errorHandling.ts`.

### CI enforcement deferred

The captain deferred F001, F002, T001, and T002 after GitHub rejected the workflow change because the workspace token lacked workflow scope. The branch drops the workflow job, typed scanner, inline test fixtures, and direct scanner dependency.

The application fixes include the additional sites from the historical typed scan. The NinjaOne retry runs outside the token refresh handler so a retry failure propagates the original API error. Its regression test checks that a successful refresh followed by a 503 retry logs the API error and propagates the same error object.

### Historical guard verification

The removed scanner used each file's nearest tsconfig for type resolution and scanned at most two projects at once. The server-only probe took 61.17 seconds and peaked at 3,102,064 KiB RSS with a 4 GiB V8 heap limit. The scan skipped unresolved types, `any`, `unknown`, tests, and declaration files.

- The guard fixture exercised try/catch, try/finally, catch/finally, nested handling scopes, and valid returns. Temporarily reverting the await in `getClientAssetById` produced a diagnostic at `client-assets.ts:313:12` and exit 1. The awaited source was restored.
- The full scan passed over 10,732 production TypeScript files in 93 projects in 303.96 seconds locally.

### Initial application verification before the repair

- From `server/`, `vitest run --maxWorkers=2 renewalsQueueActions.createDraftBehavior client-assets.groupAuthorization ticketLayoutPreference.defaults` passed 12 tests. The tests exercise expected asynchronous rejections, successful results, and unexpected rejection propagation.
- From `server/`, `TEST_DB_NAME=return_await_draft_test TEST_DB_PORT=5432 vitest run --maxWorkers=1 clientPortalAssetReturnAwait.db` passed against migrated Postgres after supplying the schema-required fixture asset tags. The real visibility query returns the authorized asset and `null` for another client's asset. A session without portal contact scope returns the mapped permission error. The latter two outcomes preserve the action's existing scope contract.
- From `server/`, `vitest run --config vitest.workspace-unit.config.ts --maxWorkers=1 workflowClient.test` passed. The workflow result settled before the Temporal connection closed.
- From `server/`, `vitest run --maxWorkers=2 ticketBentoActions ticketBundleActions ticketCategoryActions.copy scheduleActions.permissions slaPauseService.test GmailAdapter.listMessagesSince GmailAdapter.monitoredLabels client-assets.contract visibilityGroupActions.test contractLineServiceActions.templateNonFixed` passed 143 tests in 14 files.
- `npm run build -w @alga-psa/<package>` passed for billing, clients, and projects. The client-portal, scheduling, and tickets npm scripts report `No input files` because those packages have no tsup entry configuration. Their supported Nx build targets are no-ops. `nx run-many -t build --projects=@alga-psa/client-portal,@alga-psa/tickets,@alga-psa/scheduling --parallel=1` passed, including 52 dependency tasks.
- `npm run typecheck -w @alga-psa/<package>` passed for billing, client-portal, clients, tickets, projects, and scheduling.
- `NODE_OPTIONS=--max-old-space-size=8192 npm run typecheck -w server` exhausted the V8 heap before reporting diagnostics. This is separate from the targeted server guard probe and the six completed package typechecks.
- `git diff --check` and `git diff --cached --check` passed.

## Reconciliation with main

PR #5141 conflicted with main at `327898c4b8`. The merge takes main’s invoice collection owner in full, including delegated-balance validation, unresolved-collection checks, and the awaited pinned-direct provider probe. The undelegated tail delegates to the probe’s own provider error handler. The merge keeps main’s removal of the two obsolete contact visibility helpers and keeps the transaction awaits in the two surviving contact actions.

A temporary TypeScript compiler scan reviewed 586 returns across the original 50 application files, including upstream changes in those files. It covered try scopes with catch or finally and catch scopes with finally. The sole unawaited thenable was the invoice owner tail described above. The probe already maps provider rejection to `provider-error`. Manual review confirmed that the untyped values were resolved data. No further await changes were needed. CI enforcement remains deferred.

### Billing timing regression from CI

Server unit shard 1 on `e45d83acebc9a133d2df85eed7df00280f5d920b` failed billing timing T158 and T150. Awaiting prepared-period billing inside the setup catch converted rollout rejections into empty error results. Run prepared-period billing after the setup handler so rollout rejections and structured catalog pricing errors reach their callers. The setup handler continues to map failures while loading the billing cycle and preparing the period. The prepared-period call stays inside the pinned transaction.

### Document denial assertions from CI

Integration shard 2 on `f9486bb540e073cb7c2730292a44ca7f1bfa0fcd` exposed assertions that expected a rejected promise from `downloadClientDocument`. The awaited action resolves its pre-existing `actionError` for hidden documents. Update the document, ticket attachment, and Zoom Phone integration assertions to check that exact result. Authorization and route response assertions retain their existing behavior.

Integration shard 3 on `5980a068d164d7ecb83a05296a997b75beb8a02a` found the same stale rejection expectation for feedback on another client's knowledge-base article. The test now checks the action's existing mapped denial and still checks that an authorized user can submit feedback. A follow-up inspection reviewed rejection assertions for functions with changed returns.
