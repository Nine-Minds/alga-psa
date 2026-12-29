# Security draft review

Start with publication across the data and storage boundary, the runner's authority response, and the document mutation check. The source findings and the Seattle recovery record describe the inputs to this change. Acceptance evidence for the implementation appears below.

| Finding | Implemented boundary | Review focus |
| --- | --- | --- |
| F001 | The finalize route uses the publisher gate. `bundles/extractManifest.ts` enforces compressed, expanded, entry, manifest, and ratio limits with incremental Zstandard decoding. | Review early termination and the independent fixed decoder window and tar metadata limits. |
| F002 | `server/src/app/api/ext-debug/stream/route.ts` verifies an active MSP user's permission and tenant installation before opening Redis for either transport. | Review the behavior of an already-open connection when access changes. |
| F003 | `bundles/publisherAuth.ts` resolves a staff session or API-key principal. `bundles/publication.ts` records opaque staging IDs with tenant and user ownership, digest, size, ETag and expiry. | Review the staged-object lifecycle and the scheduled sweeper's operation during storage failure. |
| F004 | `ee/runner/src/http/server.rs` authenticates privileged routes before JSON or authority lookup. `install-config/route.ts` resolves the enabled install, version, hash, grants, limits and configuration. It validates the optional user's tenant membership and checks the portal client against the user's contact. | Review the deployed reverse-hop service configuration and canonical grants against real extensions. |
| F005 | `ee/runner/src/http/idempotency.rs` scopes reservations and replays by tenant, extension, install, version, runner route and key. The fingerprint binds the effective HTTP and execution request. | The store is process-local. Pending requests conflict, entries expire after five minutes, and replay bodies are capped at 64 KiB. Confirm these limits match retry expectations. |
| F006 | Both iframe modes omit `allow-same-origin`. The configured external host must be on a different registrable domain. The bridge checks the exact window and opaque origin, and transfers API responses on a document-owned port. | Test sample extensions and older bundles. The `sha256-ui1:` path and versioned ETags roll over cached UI. |
| F007 | `bundles/verify.ts` verifies Ed25519 signatures over the bundle digest. The publication transaction owns the registry entry and version writes and compensates newly written objects on storage failure. | Review entry resolution, the per-tenant and name advisory lock, and reconciliation when a storage delete or a database commit has an ambiguous outcome. |
| F008 | The persistence and authorization endpoints check a private service credential in constant time and reauthorize the writer. The persistence route caps request and update bytes, and the storage action caps the serialized document. | Exercise coordinated credential rotation and confirm production mounts before switching traffic. |
| F009 | The document live-token route and snapshot action authorize the exact document for update and mint a short-lived token. Hocuspocus rejects unknown rooms, validates signed room and user claims, and rechecks authorization. | Review the client portal sharing policy and the editor's reconnect behavior. Ticket and notification rooms retain their existing authorization. |

## Rollout and rotation

1. Run both migrations before the new publishers. `20261226230000_scope_extension_registry_entries` (from main) assigns owners and replaces the global publisher/name constraint. `20261227220000_secure_extension_publishing` adds tenant-scoped staging and the signature status. They work in timestamp order on a fresh database, and in the reverse order on a database that ran only the second one. An entry is identified by owner tenant, publisher and name: each tenant that publishes a name gets its own entry, and no tenant can add a version to another's. This ownership rule follows main and is **awaiting the captain's confirmation**. A legacy entry without an owner can be claimed by its sole installing tenant; otherwise publishing is refused with `EXTENSION_ENTRY_UNASSIGNED` until an operator assigns it. Releases previously stored without verification are marked unverified.
2. Provision independent `collab_persist_api_key`, `hocuspocus_jwt_secret` and `runner_service_token` files with `scripts/generate-secrets.sh`. On an existing installation, the script repairs empty or known development service files. `scripts/generate-secrets.sh --rotate` replaces these three service credentials and preserves database, authentication and encryption keys. Remove any earlier environment overrides for the rotated credentials. Run it in a maintenance window, then recreate the server and Hocuspocus together. Recreate every runner and scheduling worker that consumes the runner token in the same window. Recreating containers remounts the atomically replaced files.
3. For Helm, the chart generates independent values and preserves existing Secret data on upgrade. Mount the same `RUNNER_SERVICE_TOKEN` Secret key in the externally managed runner. If you configure `runner.serviceTokenSecret`, use that Secret for the runner too. Set `REGISTRY_BASE_URL` on the runner to the internal web application's origin. Retain `ALGA_AUTH_KEY` for static install validation and host lookup.
4. Roll out the app and job callers with the runner credential and the execution-authority route before rolling out runner enforcement. Keep the registry URL internal. The public runner allowlist contains `GET /healthz`, `GET /` and `GET /ext-ui/:extensionId/:contentHash/*path`. Execution and warmup require service authentication.
5. Roll out the document mint route and editor before the Hocuspocus switch, or coordinate the two services in one window. Existing signed document tokens over 300 seconds cease to work for new admissions. Editors reconnect with fresh credentials. Tabs on cached clients may need a reload.
6. Rebuild extension UIs with the updated iframe SDK before using credentialed proxy calls from opaque frames. Use the bridge for application operations. Cookies, shared application storage and parent DOM access are unavailable to extension scripts. Purge any legacy CDN entries serving extension assets and switch bookmarks or links to the versioned UI URL.

## Test requirements

The test ledger records fixture results separately from running Seattle services. A targeted test result establishes only the behavior its assertions exercise.

| Requirement | Fixture and assertions |
| --- | --- |
| T001 | Migrated publisher suite rejects forged request headers, absent sessions, client users and read-only staff. Registry and bucket counters remain unchanged. |
| T002 | Session and API-key publishing tests send foreign tenant selectors in the query and body and assert the authenticated staging location and registry result. An API key sent with another tenant's `x-tenant-id` is refused with 401. |
| T003 | Migrated staging test checks cross-tenant finalize and abort refusal, expiry and sweeping, and matching route/action key shapes. |
| T004 | Injected copy and manifest failures roll back registry writes, including a legacy claim, and remove canonical objects. A second tenant publishing the same bundle gets its own entry and adds nothing to the first. |
| T005 | Extractor unit cases cover cap configuration, compressed-read preflight, expansion, entry/manifest limits, unsafe tar names and early completion. |
| T006 | Finalize receives an unreadable archive and an unsupported signature. Extraction rejects first and registry and canonical storage remain unchanged. |
| T007 | Unit and migrated route fixtures cover required, invalid, incorrect, unsupported and valid signatures. The stored status and finalize response report verification. |
| T008 | Publisher budget unit tests vary forwarded IP headers, exercise a second tenant, fill the 10,000-actor store and verify admission after expiry. |
| T009 | Migrated tests call all three server actions directly as staff lacking write permission and as a portal user. |
| T010 | SDK mock checks API-key-only publication and stops on rejection. Migrated API-key tests exercise owner RBAC and the duplicate 409 envelope. |
| T011 | Fourteen SSE and poll cases cover query/header isolation, role and permission gates, malformed IDs and missing installations before Redis. |
| T012 | Rust loopback integration covers public root/health/static delivery, missing and wrong credentials, startup refusal, and default denial of an unregistered route. |
| T013 | Rust execution tests reject mismatched routing, installation, version and digest against a trusted authority fixture. The migrated EE route fixture checks that portal actors receive execution authority only for the client established by their tenant contact. |
| T014 | The gateway and scheduled handler fixtures check the outgoing runner token. The isolated Rust HTTP fixture enforces it. Live Temporal and runner execution require an aligned deployment. |
| T015 | Rust store tests cover identical replay, per-dimension fingerprint changes, tenant/install/version scoping, expiration, eviction and errors. |
| T016 | The Docker iframe component test verifies the sandbox and accepts readiness only from the exact frame and opaque origin. |
| T017 | Proxy tests cover mandatory headers on 200 and 304 responses and refusal outside static delivery. Domain tests reject the application host and cookie-sharing siblings. |
| T018 | The iframe bridge test carries an API response over a transferred port and ignores a different source window. |
| T019 | Hocuspocus tests cover credentials, claims, lifetime and unknown room handling. The auth hook refuses a conflicting established writer identity. |
| T020 | The mint route rejects absent sessions, machine principals and denied documents. The action tests cover portal visibility, and token tests check the signed claims and 300-second lifetime. |
| T021 | The migrated collaboration suite starts an isolated Hocuspocus and persistence fixture. It covers authorized sync, tokenless/forged admission refusal, tenant binding and access revocation. |
| T022 | The migrated collaboration suite checks service credentials, including configured development values, and UUIDs. The request, decoded update and resulting document limits leave the saved row unchanged. |
| T023 | Compose parsing, Hocuspocus build guard, Helm render and four negative production startup fixtures cover credential wiring and known-default refusal. |
| T024 | The Rust HTTP fixture checks authentication and mismatched authority before replay. Cache reservations are acquired only after registry validation. |
| T025 | The Rust store exercise covers tenant scoping. The HTTP fixture sends the same key through two independent tenant installation contexts. |
| T026 | Disposable secret-directory tests cover repair and explicit rotation, preservation of established keys and coordinated-restart instructions. |
| T027 | The Rust static handler fixture checks sandbox and nosniff on HTML and JavaScript, conditional requests, CSP override and versioned ETags. |
| T028 | Editor/provider unit tests cover cached tokens, pre-expiry refresh, retry and denied connection behavior. Snapshot tests cover in-process issuance, and the isolated Hocuspocus suite covers reconnect with queued edits. |
| T029 | The Rust allowlist is explicit in the router. The static proxy backend test asserts the service credential on the outbound static request. |

## Feature coverage

| Boundary | Features | Regression evidence |
| --- | --- | --- |
| Publication authentication and staging ownership | F001, F003, F010–F013, F015–F017 | T001–T004, T006, T008–T010 |
| Extraction limits and signature trust | F007, F014 | T004–T007 |
| Runner service authentication and registry authority | F004, F018–F020 | T012–T014, T024, T029 |
| Runner cache ordering, bounds and isolation | F005, F021 | T015, T024–T025 |
| Debug stream tenant binding | F002, F025 | T011 |
| Extension iframe isolation and delivery | F006, F022–F024 | T016–T018, T027, T029 |
| Document token issue, room admission and reconnect | F009, F026–F028 | T019–T021, T028 |
| Collaboration persistence and service credentials | F008, F029–F031 | T021–T023, T026 |

## Seattle runtime

On December 28 at 02:02 UTC, the registered `dev-server` and a direct Tailscale request to `/api/readyz` returned HTTP 200. The database and Redis checks passed. The active Next production bundle was still `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The source receipt identified the server and worker images as `df5261277b5c084e36fe60bd51823564a807356e`. The source check rejected the dirty checkout.

The workflow-worker container was running and waiting for Temporal. Its published health port reset the connection, `temporal-dev` had exited with code 1, and no Temporal worker was listed. Fixture evidence covers scheduling credential forwarding and a runner execution. Live scheduled execution and live verification of the security draft require an aligned build and healthy workers.

The final staged sources passed server and EE typechecking and an isolated route-scoped EE production build. The build emitted the corrected document token route and eight other security routes. The full webpack retry reached its 12 GiB Node heap limit during compilation. The [verification log](SCRATCHPAD.md#recovery-verification-2026-12-28-utc) records each build outcome.

## Repair round, 2026-12-28

This round merged main, adopted its ownership rule and fixed three smaller defects. The [verification record](SCRATCHPAD.md#repair-round-2026-12-28) has the commands.

- Read first: entry resolution, locking and compensation in `ee/server/src/lib/extensions/bundles/publication.ts`, the savepoints in `registry-v2-repo-knex.ts`, then the two migrations.
- The debug stream reads the mounted `redis_password` secret. `DEBUG_STREAM_REDIS_PASSWORD` still takes precedence.
- The debug console no longer offers a tenant field.
- A failed manifest extraction shows the refusal without manual manifest entry.

The live demonstration has not been repeated on the merged revision. Before it:

- Remove `DEBUG_STREAM_REDIS_PASSWORD` from `~/.config/alga-workspace/review.compose.json`, which hides the secret-file fix.
- Run main's `20261226230000` migration on the dev database. It still has the global publisher/name constraint, so a second tenant cannot publish live until then.

## Deployment review follow-up

Compose sets the worker's runner URL to the published runner endpoint and mounts the per-install token file. The standalone Kubernetes Deployment uses the runner Service in `msp` and references `extension-runner-credentials` in `temporal`. For Helm, set the runner URL and a Secret reference in the worker's namespace together. Provision the worker Secret with the same service token as the runner and application before enabling scheduled invocations. See the [worker Helm settings](../../../helm/temporal-worker/README.md#scheduled-extension-invocations) and [standalone deployment instructions](../../../temporal-workflows/README.md#configuration).

Client, service, and invoicing host APIs still prefer their dedicated storage token. Otherwise, they resolve the runner service token from the environment or mounted file. Gateway service tenant resolution accepts only the runner service token and still rejects mixed session and service authentication.

The focused Helm and deployment suites passed 24 tests. Seattle's Compose config rendered the default host endpoint, host mapping and token mount, and a second render confirmed the endpoint and token override reach the worker. The 12 scheduler integration tests passed against disposable PostgreSQL, including credential forwarding and refusal to send a request without a configured endpoint. The 16 host API tests and 44 gateway and runner-auth tests passed, including file-only credentials and credential precedence. Server, EE server and jobs typechecks passed. These checks ran without starting or deploying the application. The full-build and live Seattle limitations above still apply.

The captain's review gate remains pending, including the ownership rule. Review publication ownership and rollback across the database and object store first, then runner authority and document mutation authorization.

### Open: browser-lane secrets (needs a `workflow`-scoped push)

The production browser lanes fail at `docker compose up` because
`.github/workflows/e2e-fresh-install-tests.yaml` does not create
`secrets/collab_persist_api_key`, `secrets/hocuspocus_jwt_secret` or
`secrets/runner_service_token`, which this branch's compose files mount.
The workspace token may not change workflow files. Apply the fix with:

```sh
git apply ee/docs/plans/2026-11-12-security-extension-platform-and-collab-boundaries/e2e-workflow-secrets.patch
```

Delete the patch file in the same commit. The values are synthetic placeholders.
