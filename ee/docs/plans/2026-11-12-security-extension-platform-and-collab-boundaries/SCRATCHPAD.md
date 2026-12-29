# Scratchpad - Authenticate the extension bundle pipeline, runner, debug stream, iframe origin and collaboration server

- Plan slug: `2026-11-12-security-extension-platform-and-collab-boundaries`
- Created: `2026-11-12`

## What This Is

Working memory for the consolidated plan. Append as you learn; update earlier notes when decisions change. Source findings are in `source-findings.md` (verbatim; do not edit).

## Per-finding status on main (checked 2026-11-12 against main at 88c634d5b5, read-only)

All nine findings are still present as described; none looked fixed. No feature needs `verifyFirst` on that basis, but the implementer must still re-confirm each by reading code before and after the change.

| # | Card (short) | Fingerprint | Status on main | Notes |
| --- | --- | --- | --- | --- |
| F001 | a6a08c7c | finalize/route.ts#POST | Present | Gate at finalize/route.ts:103-110 is `!insecureBypassAllowed() && !isAdmin(req)`; `isAdmin` reads `x-alga-admin`. `extractManifestFromBundle` (extBundleActions.ts:74-133) concatenates the whole compressed stream then `fzstd.decompress` full output, no cap. Called at ~344-358, before `verifySignature` (~410) and tenant resolution (~452). `abort/route.ts` has the same header gate. |
| F002 | 67f21906 | ext-debug/stream/route.ts#assertAccess | Present | `effectiveTenant = tenantIdFromQuery?.trim() \|\| currentUser.tenant` (route.ts:~52); comment even says the query param is "the only selection mechanism". Test at route.test.ts:~76-90 asserts query-tenant is honored. |
| F003 | 208ccd64 | upload-proxy/route.ts#POST | Present | Same header gate; writes to `sha256/_staging/<uuid>/bundle.tar.zst` with no tenant. Middleware (server/src/middleware.ts ~585-600) only checks `x-api-key` is present. Note `server/src/app/api/ext-bundles/*/route.ts` are thin wrappers loading the EE route. |
| F004 | b916e68f #1 | runner server.rs#execute | Present | Router at server.rs:~118-126; `execute` only checks tenant/extension headers nonempty; `req.providers` builds the capability set; `/warmup` is also unauthenticated. Gateway fetch (server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:~361) sends no service token at all. `packages/product-ext-proxy/ee/runner-backend.ts` and `ee/server/src/lib/extensions/runner/backend.ts` send `x-runner-service-token` only if configured. |
| F005 | b916e68f #2 | runner server.rs#CoreState | Present | `IdemMap = Arc<Mutex<HashMap<String, ExecuteResponse>>>`, lookup before any validation, unbounded insert. Gateway forwards caller `x-idempotency-key`. |
| F006 | f1880db2 | DockerExtensionIframe.tsx | Present | `sandbox="allow-scripts allow-forms allow-popups allow-same-origin"`; allowedOrigin derived from the iframe's own src (same origin) so the origin check is a no-op. `ExtensionIframe.tsx:215` has the same flags (custom-domain mode, needs verification). `iframeBridge.ts` default sandbox is the invalid string `'allow-scripts, allow-same-origin'`. `/runner/[[...path]]/route.ts` proxies runner static assets with no CSP. |
| F007 | b50481d4 | extBundleActions.ts#finalizeUploadInternal | Present | `verifySignature` in `ee/server/src/lib/extensions/bundles/verify.ts:~283-300` is a stub ("stub acceptance"); call passes `bundleBytes: undefined`; `upsertVersionFromManifest` runs unconditionally with the result. |
| F008 | edc21b7a | collab/persist/route.ts#POST | Present (line numbers moved) | Compose default now at docker-compose.ce.yaml:~50,391 and docker-compose.ee.yaml:~69,473 (review cited 36/332 and 53/406). Helm already generates a random 64-char value (helm/templates/secret.yaml). `hocuspocus/server.js` passes `COLLAB_PERSIST_API_KEY \|\| ''`. |
| F009 | b76b45a4 | hocuspocus/tenantValidation.js#validateDocumentRoomAccess | Present | Ticket rooms (JWT) and `notification-signals:` rooms (audience-bound JWT with 300s ceiling) are already authenticated; document rooms still only compare `?tenantId=` with the room name; unknown rooms return `{status:'bypass'}`. `CollaborativeEditor.tsx:~155` and `syncCollabSnapshot` connect with `parameters: {tenantId, userId}` and no token. |

## Decisions

- (2026-11-12) One feature per finding (F001-F009); F010+ are shared helpers/infra that the findings' suggested fixes imply. Findings with two items on one card (runner card) are F004 and F005.
- (2026-11-12) Use the existing session/API-key principal + `hasPermission('extension', ...)` pattern for the bundle routes rather than inventing a new auth layer; `requireExtensionApiAccess` in `ee/server/src/app/api/extensions/_auth.ts` is the closest existing helper.
- (2026-11-12) Document-room tokens follow the existing ticket / notification-signals token design (HS256, audience/scope, <=300s) rather than a new scheme; fold the three validators into one table-driven validator (matches the existing `LEVERAGE: pattern hocuspocus-room-validation` marker).

## Discoveries / Constraints

- The server actions `extUploadProxy`, `extFinalizeUpload`, `extAbortUpload` live in a `"use server"` module and perform no permission check at all; fixing only the routes leaves them open to any authenticated user (including client-portal users if they can reach the action).
- Key-shape inconsistency: the upload route issues `sha256/_staging/<uuid>/bundle.tar.zst` and the finalize/abort routes require `sha256/` prefix, but `finalizeUploadInternal` requires `/_staging/` and its error text expects `tenants/<tenant>/_staging/<id>/...` (which is what `extUploadProxy` produces). Pick one canonical, tenant-bound shape.
- `extAbortUpload` deletes any key containing `/_staging/`, so a caller could delete another tenant's staging object.
- `createExtensionIfMissing` is a global-registry upsert by (name, publisher); no ownership concept. Registry rows are global, bundles are tenant-keyed in S3.
- `hasPermission(..., 'extension', ...)` already used by `extRegistryV2Actions` (with a "skip if no user" escape for API-key flows) and `extensionActions`.
- Compose does not pass `HOCUSPOCUS_JWT_SECRET` to the server or hocuspocus services (only `docker-compose.e2e-emulators.yaml` and Helm do). In production `getHocuspocusJwtSecret` throws without it, so ticket live tokens would also fail on Compose production; fix together with the persist secret.
- Compose still contains `local-runner-key` as the `RUNNER_SERVICE_TOKEN` default (docker-compose.ee.yaml:~106) and `.env.runner` / `.env.runner.example` carry it; `.env.example` leaves it blank.
- Extension UI reaches APIs via host-side postMessage (`apiproxy` -> `/api/ext-proxy/<id>/...`), which is why dropping `allow-same-origin` should be viable.
- SDK `sdk/alga-client-sdk/src/lib/publish.ts` sends `x-alga-admin: true` ("For local dev") plus `x-api-key`; that path breaks when the header is removed.
- Dev docs referencing `x-alga-admin` / `EXT_BUNDLES_ALLOW_INSECURE`: `ee/docs/extension-system/{enterprise-build-workflow,e2e-minio-walkthrough}.md`, `samples/hello-world-e2e.md`, and the older `ee/docs/plans/2025-08-21-extension-upload-proxy-streaming-plan.md` (historical; leave).
- Sibling consolidated security plans exist under `ee/docs/plans/2026-11-12-security-*`; `secrets-hygiene`, `authz-kernel-and-workflow-fail-closed` and `inbound-ingress-authenticity-and-webhook-secrets` may touch compose defaults. Check for overlap before implementing the compose/secret changes so the two PRs do not conflict.
- `server/.next-review-probe/` is a stale build artifact in the working tree; ignore it when grepping.

## Commands / Runbooks

- Existing tests to extend or rewrite: `server/src/app/api/ext-debug/stream/route.test.ts`, `ee/server/src/__tests__/integration/ext-bundles-finalize-duplicate.route.integration.test.ts`, `server/src/test/unit/hocuspocus/tenantValidation.test.ts`, `server/src/test/integration/collaborativeEditing.integration.test.ts`, `ee/runner/tests/api_execution_integration.rs`, `ee/server/src/lib/extensions/__tests__/runner/backend.test.ts`.
- Local runner: see `ee/docs/extension-system/local-development.md` (token defaults there must change too).
- Migrations touching tenant tables: use the `citus-migration-gotchas` skill.
- Secret generation: `scripts/generate-secrets.sh` (Docker secrets pattern used for `alga_auth_key`, `nextauth_secret`).

## Links / References

- Source cards and original PRs: see PRD "Source cards" (PR #4227, #3737, #3689).
- Key files: `ee/server/src/app/api/ext-bundles/*`, `ee/server/src/lib/actions/extBundleActions.ts`, `ee/server/src/lib/extensions/bundles/verify.ts`, `ee/runner/src/http/server.rs`, `server/src/app/api/ext-debug/stream/route.ts`, `packages/product-extensions/ee/DockerExtensionIframe.tsx`, `ee/server/src/lib/extensions/ui/iframeBridge.ts`, `server/src/app/api/internal/collab/persist/route.ts`, `hocuspocus/*`.

## Open Questions

See PRD "Open Questions" (signature algorithm, cross-tenant registry namespace, runner authority resolution strategy, dedicated extension-UI origin, token read/write scope, cross-tenant debug need).

## Review follow-ups (test strength)

- Added T024/T025 (idempotency lookup ordering and cross-tenant poisoning), T026 (Compose rotation deliverable); strengthened T013 (caller-supplied hash/version/install), T019 (missing/mismatched userId), T020 (client-portal refusal), T022 (body/update/document size caps), T023 (sebastian123 removal).

## Review follow-ups round 2 (test strength and decisions)

- Decision: runner route boundary recorded in PRD 'Runner route authentication boundary': auth by default; allowlist is /healthz, GET / (root_dispatch) and GET /ext-ui/* (custom-domain browsers hit them directly, content-addressed static delivery, CSP sandbox + nosniff compensate); /v1/execute and /warmup always authenticated. Rationale: root_dispatch redirects the browser to /ext-ui with no way to carry a service token. Tests T012 (route table), T029.
- Strengthened T015 (each fingerprint dimension tested separately), T005 (early stop after manifest.json, compressed-read cap before buffering, env-overridable caps), T003 (staging TTL cleanup, canonical key shape), T007 (unsupported algorithm, unverified presentation), T011 (crafted extensionId, POST log removal), T012/T017.
- Added T027 (ext_ui.rs headers and immutable Cache-Control interaction), T028 (collab token refresh/reconnect/failure unit tests), T029 (route-boundary decision).

## Seattle repair verification, 2026-12-27

The card checkout and the running server and workflow-worker images were aligned at `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The checked-out card branch initially matched the local `origin/main` ref. The branch reflog showed it was created from the fetch of main. The full board run history showed no earlier Draft Implementation run. The repository plan path was absent from that revision and its reachable local history. `git ls-remote --exit-code --heads origin '*5be894da*' '*21f6a0c2*'` found no matching remote branch. The checkout evidence supports a main-based workspace with pre-existing collaboration improvements. A read-only fetch of the newer upstream main at `254f5af67dbab6b199fe998460eea8b3f1132baf` located PR #5065, merged at `85df6cdd6a`. That change includes the publisher gate (`e387cf97dc`) and tenant-owned registry entries (`2f1feaf24a`). At the newer revision, `ee/server/src/lib/actions/extBundleActions.ts:93–104,188–189,553–554,583–584` shows the publisher gate and tenant-bound key handling. It still accepts storage keys, eagerly decompresses at :139, and calls the same signature verifier. The newer revision still carries the debug tenant selector, runner idempotency map, same-origin sandbox flag and unknown-room fallback. The five-file plan is absent there too. These were source comparisons only. Seattle continued serving the bound revision. No revision containing the full implementation was identified.

The board resumed the `dev-server` observer at 21:19:58 UTC. Its saved command requests Seattle source reconciliation and follows the user service journal. `alga-workspace-source repair-status` showed ready with zero failures at the tested revision. The supervisor served its production backend at that revision, and its dev backend was stopped. The source service journal records an initial readiness timeout at 02:13:30 UTC after image reconciliation. The supervisor reports the initial production build finished at 02:23:31 UTC. Subsequent reconciliations completed and the board health check now receives HTTP 200. Those records establish recovery from the earlier readiness timeout and alignment of the pinned build.

The assigned branch, `codex/seattle-5be894da-86b7-46e0-af11-197648532894`, now contains evidence commit `35a54a80fdff39ed28c0b6705173a6ec42082e6b` in `/home/alga/alga-psa`. All five plan files are tracked there. The runtime evidence remains pinned to `ecd1fe7b1aa18183c29be6270870e53da6ee5051`, the revision verified before the documentation-only update. The Seattle source reconciler observes checkout changes on its own schedule. No manual application start, mode change, source sync or rebuild was requested.

### Implementation revision recovery

The card lease, local Git binding receipt and provisioner's checkout receipt all name `refs/heads/main` as the source and `ecd1fe7b1aa18183c29be6270870e53da6ee5051` as the initial checkout. The assigned branch reflog showed only initial checkout before the evidence was brought onto it. Board history including previous executions showed only the current Draft Implementation run and no Implement run. Card state contained no implementation SHA or PR, and no matching remote card or plan ref was advertised. The newer upstream main provides the partial bundle changes described above.

Recovery requires a manual source decision. The captain or card owner needs to identify and bind an existing implementation ref, with a verifiable SHA, or authorize a separate implementation round if that source does not exist. Application readiness is already established for the baseline and does not resolve the missing source. Once a complete revision is available, verify that the workspace contains it and that the running app matches it before collecting security acceptance evidence. The workflow worker's Temporal dependency, missing live runner and failed full application typecheck remain separate verification gaps.

### Live checks

All application requests used the workspace Tailscale address. The service readiness report and direct confirmation were captured before the documentation commit.

| Command or check | Result |
| --- | --- |
| `alga-dev workflow-list-services --projectId=5be894da-86b7-46e0-af11-197648532894 --health=true` | Registered `dev-server` reported ready, with HTTP 200 on `/api/readyz`. |
| `curl -fsS "http://$(tailscale ip -4):3000/api/readyz"` | HTTP 200 with database and Redis checks both true. |
| `~/.local/bin/alga-workspace-source check` | Exit 0, returned the tested revision. The source receipt covers server and workflow-worker images. |
| Tailscale HTTP smoke | `GET /auth/msp/signin` returned 200. Credential-free `POST /api/ext-bundles/upload-proxy` and `POST /api/internal/collab/persist` each returned 401. These requests establish routing and the default denial path only. |
| `alga-workspace-stack ps -a`, workflow-worker logs and its published `/readyz` | Temporal exited with status 1. The worker logged “Temporal is unavailable - sleeping” and its published health port reset the connection. No runner service was running. Scheduler and runner acceptance checks remain blocked. |
| Read-only PostgreSQL catalog query on `server` | `extension_registry`, `extension_version` and `document_block_content` exist. No extension staging relation was found in the installed schema or a corresponding migration in the checkout. |

### Finding and test coverage at the tested revision

All paths and line numbers below refer to `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. Feature and test status in the copied JSON remains open. A passing baseline suite does not close a plan requirement unless its assertions cover that requirement.

| Finding and related features | Baseline evidence | Plan tests and remaining coverage |
| --- | --- | --- |
| F001, F010, F014–F016 | `ee/server/src/app/api/ext-bundles/finalize/route.ts:43–49,107` retains the header gate. `ee/server/src/lib/actions/extBundleActions.ts:103` still uses eager decompression. The callable actions at :152, :513 and :532 lack the shared publisher gate. | T001, T005, T006, T008 and T009 remain open. The live credential-free request does not verify principal-derived authorization or bounds. |
| F002, F025 | `server/src/app/api/ext-debug/stream/route.ts:52,82–85,380–398` retains query-selected tenancy and POST logging. The existing test at `server/src/app/api/ext-debug/stream/route.test.ts:76` expects the session gate to allow query tenant selection. | T011 remains open. Existing tests exercise basic permission gates and confirm the legacy expectation in mocked coverage. |
| F003, F010–F013, F016–F017 | `ee/server/src/app/api/ext-bundles/upload-proxy/route.ts:38–40,102` and `ee/server/src/app/api/ext-bundles/abort/route.ts:45–47,86` retain the header gate. `ee/server/src/lib/actions/extBundleActions.ts:179,290,532–547` uses raw staging keys. `sdk/alga-client-sdk/src/lib/publish.ts:145,169` still sends the legacy admin header. | T001–T004 and T009–T010 remain open. The existing duplicate-envelope test mocks finalize and cannot prove migrated staging ownership, storage compensation or API-key publisher permissions. |
| F004, F018–F020 | `ee/runner/src/http/server.rs:123–136,262–270,294–338` registers privileged routes directly and consumes request-supplied execution context. The shared backends send a configured token, but the gateway fetch at `server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:361–389` has no service token, and `docker-compose.ee.yaml:107–109` retains defaults. | T012–T014 and T029 remain open. The shared-backend unit check verifies only one configured token hop. |
| F005, F021 | `ee/runner/src/http/server.rs:24,205–210,401–404` retains the unscoped map, early replay and unbounded insertion. | T015, T024 and T025 remain open. No Rust build or runner fixture execution was available. |
| F006, F022–F024 | `packages/product-extensions/ee/DockerExtensionIframe.tsx:120` and `packages/product-extensions/ee/ExtensionIframe.tsx:217` retain same-origin sandbox permission. `ee/server/src/lib/extensions/ui/iframeBridge.ts:33–43` still uses the legacy default. `server/src/app/runner/[[...path]]/route.ts:29–35` forwards headers without adding sandbox policy, and `ee/runner/src/http/ext_ui.rs:305–342` applies different headers to its 304 path. | T016–T018, T027 and T029 remain open. The CE bridge and SDK proxy suites cover basic behavior. The EE sandbox, opaque-origin ready handshake and cached-response policy still need evidence. |
| F007, F013 | `ee/server/src/lib/extensions/bundles/verify.ts:283–300` still returns stub acceptance. `ee/server/src/lib/actions/extBundleActions.ts:427–452,467–486` calls it without bundle bytes, then writes metadata before canonical storage promotion. | T004 and T007 remain open. Signature policy, unsigned presentation and failure compensation lack behavioral evidence. |
| F008, F029–F031 | `docker-compose.ce.yaml:50,394` and `docker-compose.ee.yaml:69,476` retain the persistence default. `hocuspocus/server.js:28,45–65` retains fallback handling. The original report of a default key alone authorizing writes is superseded by the writer credential and authorization check at `server/src/app/api/internal/collab/persist/route.ts:20–56`. Constant-time comparison and body/update caps are still missing there. `helm/templates/secret.yaml:141–142,207–208` generates secrets, and both deployments reference them. | T021–T023 and T026 remain open. 401 and Compose consistency checks cover basic denial and syntax. Rotation, startup credential enforcement, Helm rendering and resource-limit behavior remain unverified. |
| F009, F026–F028 | The original query-only document admission path has been superseded. `hocuspocus/server.js:75–94` verifies a signed token and rechecks writer access at authentication. `hocuspocus/tenantValidation.js:50–70` pins HS256, audience and room scope, while :158–177 still permits unknown room names through its fallback and checks the tenant query. `shared/lib/documentRoomToken.ts:11–24` mints 900-second tokens. `packages/documents/src/actions/collaborativeEditingActions.ts:17–29,69–75` mints through a guarded server action and in-process snapshot path. | T019–T021 and T028 remain partially covered. Remaining gaps include the 300-second document token ceiling, unknown-room rejection, full claim validation, and the plan's mint endpoint and client-portal matrix. |

### Independent checks

Commands in this table ran against `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. Vitest commands used `--coverage.enabled=false --maxWorkers=1`. Unit checks ran with `SKIP_DB_TESTS=1`. Database suites used the existing Postgres service on port 5432 with disposable test database names. Test secrets were supplied from fixture configuration and never captured in this record.

| Command and working directory | Result |
| --- | --- |
| `server: vitest run --config vitest.server-colocated.config.ts src/app/api/ext-debug/stream/route.test.ts src/lib/extensions/ui/iframeBridge.test.ts` | 11 passed. Includes the legacy debug query-tenant expectation. |
| `server: vitest run src/test/unit/hocuspocus/tenantValidation.test.ts src/test/unit/documents/collaborativeEditorConfig.test.ts` | 25 passed. Includes verification of signed document claims and existing ticket and notification behavior. |
| `server: vitest run --config vitest.workspace-unit.config.ts ../ee/server/src/lib/extensions/__tests__/runner/backend.test.ts ../sdk/extension-iframe-sdk/src/ui-proxy.test.ts` | 9 passed. An initial targeted invocation with the EE unit config collected zero files. |
| `server: vitest run ../packages/documents/src/components/CollaborativeEditor.init.test.tsx ../packages/documents/src/actions/collaborativeEditingActions.test.ts` | 20 passed. An initial invocation with the package-local config collected zero files. |
| `ee/server: vitest run --config vitest.integration.config.ts src/__tests__/integration/ext-bundles-finalize-duplicate.route.integration.test.ts` | 3 passed after setting the harness's `DB_PORT=5432` with local DB connection settings. Initial attempts using the default port 5472 failed before collection. The suite used a migrated fixture database, but mocks the finalize action and only tests the legacy duplicate envelope. |
| `server: vitest run src/test/integration/collaborativeEditing.integration.test.ts` | 23 passed on retry with a warm migrated schema and an independent Hocuspocus test server. The first attempt timed out during the 120-second cold database setup and skipped all 23 cases. Passing cases cover authorized persistence, room sync, rejected credentials, access revocation and reconnect. They do not verify the deployed Hocuspocus image, the 300-second maximum, or persistence size limits. |
| `npm -w @alga-psa/documents run typecheck` and `npm -w sdk/alga-client-sdk run build` | Both exited 0. |
| `npm run guard:hocuspocus-compose-build`, `node --check` for `hocuspocus/{server,tenantValidation,CollabPersistenceExtension}.js`, and `alga-workspace-stack config --quiet` | All exited 0. Configuration parsing cannot establish secure production startup or rotation. |
| `cargo test --manifest-path ee/runner/Cargo.toml --locked` and `helm version --short` | Both blocked by missing CLIs. Helm template inspection was source-only. |
| `NODE_OPTIONS=--max-old-space-size=10240 ./node_modules/.bin/tsc --noEmit -p ee/server/tsconfig.json` | Passed on retry. The initial 6144 MiB attempt reached the Node heap limit. |
| `NODE_OPTIONS=--max-old-space-size=10240 npm -w server run typecheck` | Failed with exit 134 at the Node heap limit. The 6144 MiB attempt also exhausted the heap. The full application typecheck produced no verdict on type correctness. |
| Existing supervisor build receipt | The pinned Next production build succeeded before this run. The build log reports that Next skipped type validation. No application rebuild was requested. |

The first review priority is the intended source revision. The evidence verifies the Seattle web app recovery and shows where the bound checkout differs from upstream. A revision carrying the complete security implementation is required before recording acceptance. The scheduler also needs a working Temporal service for live runner invocation checks.

## Implementation draft, 2026-12-27

The work order superseded the instruction to recover a missing implementation SHA. The work started on df5261277b5c084e36fe60bd51823564a807356e. The XO fact requiring a prior implementation SHA or scope decision was retired. The attached board plan and tracked source-findings.md were preserved. The nine findings and every plan test are mapped in [REVIEW.md](REVIEW.md).

### Implementation decisions

- PR #5065 supplied the authenticated API-key pattern and fixture approach. This draft uses the upstream owner-column name and keeps a global, case-insensitive publisher/name namespace. It serializes namespace creation and wildcard allocation. A pre-existing registry entry is claimable by its sole installer.
- Staging records precede the immutable upload and store its size, digest and ETag. Finalization reads in bounded streams, validates the exact digest, and uses a detached Ed25519 signature verified with Node crypto. The UI and API report verified or unverified explicitly. Transaction failures roll back metadata. Object compensation runs under the namespace lock when a second database check is necessary.
- A runner authenticates before execution or warmup. The app's internal registry endpoint re-resolves the enabled install and verifies optional user membership. It supplies the grants, configuration, secret envelope and limits. Public GET routes serve health, host redirects and validated static assets.
- The replay store keeps at most 1,024 process-local entries. Successful responses up to 64 KiB expire after five minutes. An in-flight reservation prevents double execution on the same runner. A conflict never returns another request's cached response.
- Extension documents use opaque origins and transfer API responses on MessagePort. Configured dedicated hosts cannot share the application's registrable domain. Path hosting and the legacy Next handler carry the sandbox policy on direct navigation. Versioned asset URLs and ETags force a new response for the updated policy.
- Document-room issue and persistence use the existing instance mutation authorizer, including explicit client visibility for portal writers. Document credentials use HS256 and have a 300-second lifetime ceiling. Writer authorization is checked again at admission, on message handling and before persistence. The editor refreshes an expiring credential before reconnecting and reports denied or exhausted refreshes as disconnected.

### Verification commands

| Check | Result |
| --- | --- |
| Server full npm -w server run typecheck with NODE_OPTIONS=--max-old-space-size=16384 | Passed on retry. The first larger-heap run surfaced the maintenance scope type mismatch, which was corrected. |
| EE tsc --noEmit -p ee/server/tsconfig.json with NODE_OPTIONS=--max-old-space-size=10240 | Passed. |
| Documents typecheck and Alga Client SDK, iframe SDK and CLI builds | Passed. |
| EE migrated database fixtures for publisher actions/routes and scheduled runner invocation | 16 passed with separate CE+EE disposable schema. Fixture storage compensates writes, and the API keys resolve through the real migrated authorization data. |
| EE extractor, rate-limit, upload-limit and installer Vitest fixtures | 23 passed. |
| Server colocated debug stream | The debug stream passed all 14 rewritten cases. |
| Server gateway, iframe/proxy, Hocuspocus and editor tests | Targeted suites passed. The gateway and scheduler verify credential forwarding. SDK/runner-backend selection passed 10 cases, and the latest document-room group passed 42 cases. Counts overlap with the affected unit groups. |
| Helm template with a disposable release name | Rendered successfully with three distinct 64-character values and deployment references. |
| alga-workspace-stack config --quiet, npm run guard:hocuspocus-compose-build, shell and Hocuspocus syntax checks | Passed. Compose emitted existing unset-variable and obsolete version warnings. |
| node --test scripts/tests/generate-secrets.test.mjs | 11 passed. Four separate production Hocuspocus subprocess checks also refused missing and known development persistence/JWT credentials before listening. |
| Isolated Next EE build | First attempt failed during module tracing because the route directory moved from [id] to the existing [documentId] segment while the build ran. The retry uses the corrected segment. |
| Locked runner tests | The repository's default Rust 1.88 cannot compile Wasmtime 45. Rust 1.101 built the locked graph. 41 library tests, 41 binary tests, eight static tests, two secret-material tests and the isolated HTTP execution test passed. The HTTP fixture ran a genuine WASM component, seeded a replay key, asserted routing/auth ordering and verified that the second tenant received its own response. The first Docker attempt timed out at runner health with the old fixture configuration. |

## Recovery verification, 2026-12-28 UTC

- Recovered the working draft on `df5261277b5c084e36fe60bd51823564a807356e`. The [review guide](REVIEW.md) maps all 31 feature IDs and 29 test IDs from plan revision 1. The tracked source findings and test definitions match the board copy byte for byte.
- The original isolated webpack retry used `[documentId]` and its log stopped in compilation. Its output directory has no `BUILD_ID` or route manifest. It supplied no terminal build result.
- The recovery full EE webpack build reached the 12 GiB Node heap limit and exited 1 during compilation. It produced no build ID. The route-scoped EE build below completed with a smaller heap from the final staged source.
- The alternative Turbopack build hit a permission error while traversing the workspace's protected tenant secret directory. A retry from the staged source snapshot was terminated after its memory usage reached about 19 GB while webpack was also compiling.
- The Seattle source receipt matched the server and worker images to `df5261277b5c084e36fe60bd51823564a807356e`. The active production Next bundle remained at `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The registered web service and direct database-backed Tailscale probe passed. The worker waited on an exited `temporal-dev` and failed its separate health probe. The app mode, containers and live credentials were left alone.
- A disposable Citus 12.1 coordinator ran the staging migration against the previous registry tables. It accepted an existing owner assignment, labeled the existing bundle unverified, distributed staging by tenant, enforced the compound primary key, and ran a transaction that locked staging and updated registry metadata. The down migration removed staging and preserved the owner assignment.
- The rotation script now replaces `local-*` development service files. Collaboration persistence rejects the historical default and `local-*` values even when the caller presents the configured value. Five production Hocuspocus subprocesses rejected missing or development credentials before listening. Eleven rotation tests passed using temporary credential files, and Helm generated three distinct 64-character values with the expected deployment references.
- The runner authority receives the portal actor's claimed client ID and validates it against the contact linked to the active tenant user. The Rust HTTP fixture checks that a client mismatch is denied before a previously populated replay entry can be returned.

| Rechecked against the recovered implementation | Result |
| --- | --- |
| Server typecheck with 16 GiB heap and EE typecheck with 10 GiB heap | Both passed after the recovery changes. |
| Route-scoped Next EE production webpack build | Exited 0 with a build ID and emitted artifacts for all nine selected routes. The manifest includes `/api/documents/[documentId]/live-token`. The staged source snapshot matched all changed implementation files byte for byte. |
| Migrated EE publication and runner authority, plus scheduled invocation | Six publication and authority cases passed with the EE extension migration overlay. Eleven scheduler cases passed independently with its self-migrating fixture. The combined run reapplied a pre-existing non-idempotent registry migration for the scheduler suite. |
| Collab migration fixture, room validation, mint route and token connection | 67 passed (25 database and isolated Hocuspocus cases, 42 unit cases). |
| Colocated debug and iframe bridge | 19 passed, including 14 SSE and poll cases. |
| Gateway, opaque iframe, proxy and editor/action units | 33 passed. |
| SDK publisher, iframe SDK and runner backends | 10 tests passed. The client SDK also compiled. |
| Rust 1.101 locked runner library, binary, HTTP authority, static, secret material and Wasmtime host suites | 100 passed. The HTTP fixture exercises genuine WASM execution. The deployed runner image remains unverified. |
| Compose parse, Hocuspocus build guard and shell/JavaScript syntax validation | Passed. The Seattle wrapper reported its existing Compose warnings. |

## Repair round 2026-12-28

- Merged `origin/main` with merge commits. Main's per-tenant ownership (`20261226230000`, `registry-v2.ts`) replaces the global publisher/name namespace described in earlier notes above. `EXTENSION_NAMESPACE_OWNED` no longer exists. The captain has not confirmed the rule.
- Publication runs main's `createExtensionIfMissing` on a transaction-bound repository. Inserts and claims run in a savepoint, because a unique violation otherwise aborts the publication transaction. Removing the savepoints makes both race tests fail with `current transaction is aborted`.
- The advisory lock is `[tenant, manifest name]`, shared by publication and compensation. A manifest without a publisher can resolve to a named publisher's entry, so the publisher is not part of the key.
- API keys use main's default tenant resolution: a foreign `x-tenant-id` gets 401. The `deriveTenantFromKey` option was removed.
- `20261227220000` no longer adds `owner_tenant_id`, and its `CREATE TABLE` is guarded for the R7 migration lint.
- Main's bundle auth suites use `stagingId` and real archives. Where a storage key was the input, the same foreign keys are still refused with 400, and another tenant's staging ID with 404.
- The EE extension suites run through `node scripts/run-additional-workspace-tests.mjs enterprise-integration ext-bundle extension-` with `DB_HOST`, `DB_PORT=5432` and admin and app credentials exported. It builds the combined CE and EE migration directory and its own database.
- A workspace warmed before the merge lacks the `node_modules/@alga-psa/ee-email-conversations` link, so the EE typecheck reports TS2307 until dependencies are reinstalled.
- The branch's opaque token flow and required runner credential had left three older suites failing (`documents/collaborativeEditingActions`, `documents/CollaborativeEditor.extensions`, `api/ext/[extensionId]` route). They now assert the new behaviour.
