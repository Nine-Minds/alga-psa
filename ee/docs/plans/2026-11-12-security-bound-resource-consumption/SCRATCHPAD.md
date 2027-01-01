# Scratchpad: Bound memory, cache growth and concurrency on shared and unauthenticated paths

- Plan slug: `2026-11-12-security-bound-resource-consumption`
- Created: `2026-11-12`

## What This Is

Working memory for the consolidated DoS / resource-bounding project. Source cards are in `source-findings.md` (verbatim, do not edit). Append discoveries as you implement.

## Decisions

- (2026-11-12) Consolidated 9 security follow-up cards (10 findings) that all share one mechanism: put an explicit size, count, time or concurrency bound at a fetch, upload, cache or rate-limit boundary. One PR can apply a small set of shared helpers (bounded response reader, bounded cache, atomic limiter with failure policy, linear-time regex) rather than ten point fixes.
- (2026-11-12) Findings are judgments with evidence, not proofs. Each feature carries `verifyFirst` where main has moved enough that the finding may already be fixed or have changed shape. Never delete a feature because it looks fixed: re-confirm, close it with evidence.
- (2026-11-12) Extra features F011-F018 are plan-added: shared helpers and call sites named in a source card's suggested fix, or the same pattern found while reading code. They are scoped by `verifyFirst` where they are discovery rather than a stated finding.

## Discoveries / Constraints

### IMPORTANT: local checkout was stale
- The local `main` checkout in `~/alga-psa` (88c634d5b5) does NOT contain packages/storage/src/ingest/ (pipeline.ts, mime.ts, errors.ts) or the write-session provider code. `origin/main` (c840595492, 2026-11-12) does. Findings F001-F004 were verified against `origin/main` via `git show origin/main:<path>`. Start the implementation worktree from current origin/main. All other cited files are identical between local main and origin/main (git diff --stat over those paths was empty).

### Per-finding status on origin/main (re-verified 2026-11-12)

- F001 openWriteSessionSink (pipeline.ts:189-194): STILL PRESENT. `Buffer.concat(pending, pendingBytes)` then `Buffer.from(joined.subarray(partSize))` inside `while (pendingBytes > partSize)`. DEFAULT_PART_SIZE is 8 MiB (providers/StorageProvider.ts:30). Max file size default 500 MiB (config/storage.ts:36,47).
- F002 sniffHead (pipeline.ts:54-70): STILL PRESENT. head chunks pushed whole, `Buffer.concat(head, headBytes)` of the full boundary-crossing chunk is passed to fileTypeFromBuffer and forwarded as one chunk. SNIFF_HEAD_BYTES = 4100. StorageService.toSourceStream emits a Buffer as one chunk (StorageService.ts:60-62).
- F003 removeSidecars (LocalStorageProvider.ts:125-137): STILL PRESENT. Source fix also requires validating the assembled file before the atomic rename (F003/T003 cover validate-before-rename). readdir of the destination directory (the shared per-tenant directory) on every doCompleteWrite (line 110) and doAbortWrite (line 121). Session layout: partial = `<path>.<uuid>.partial`, sidecars `<partial>.<n>`; localHandle() validates the partial is a sibling of the final path.
- F004 uploadFile MIME spoof: ALREADY FIXED for non-image uploads (T004 main-path cases are guards only, they pass on current origin/main); STILL BROKEN in the entity-image branch SVG shortcut (StorageService.ts ~383-430 on origin/main: `isSvg` by extension or declared type, stored as-is as image/svg+xml with no content check). That SVG case is the regression test that fails without the fix. Close the main path with file:line evidence; fix the SVG branch. Original note: StorageService.uploadFile routes non-entity-image uploads to ingestAndRecord (StorageService.ts:185-221) -> ingestToWriteSession with sniffHead + resolveUploadMime (ingest/mime.ts), which stores the detected type and rejects mismatches; the declared type is only pre-checked (`validateUpload(origin, declaredMime, 0)`). Marked verifyFirst. Residual: entity-image SVG shortcut (confirmed, see above; raster branches do sniff with fileTypeFromBuffer) and uploadStream (F018).
- F005 tryConsume (TokenBucketRateLimiter.ts:286-382): STILL PRESENT and still used by enforceApiRateLimit (server/src/lib/api/rateLimit/enforce.ts:104-105). tryConsumeAtomic (line 397) exists, takes no configOverride and fails closed on EVAL error, whereas tryConsume fails open (remaining -1 = Redis unavailable; enforce.ts:132 emits the redis-unavailable metric). The extension gateway (packages/product-ext-proxy/ee/gateway/access.ts:242) already uses tryConsumeAtomic and treats remaining < 0 as 503. Bucket state JSON is `{tokens,lastRefillMs}` in both paths so the buckets are compatible.
- F006 verifyLicense (verify-license.ts:17,53-64): STILL PRESENT. Note submitLicense is behind assertAdminPermission (licenseManagementActions.ts:155-158), so the actor is a tenant admin rather than any authenticated user; lowers likelihood, not the need for a bound.
- F007 fetchClientMetadata (ee/server/src/lib/mcp/oauth/clients.ts:96-134): STILL PRESENT. `clearTimeout` in `finally` right after headers, then `await res.text()` then length check. Shared helper available: server/src/lib/net/safeFetch.ts (pinned address, manual redirects, streamed byte cap, total timeout); ee/server/src/lib/mcp/idpNetwork.ts already imports it via `@/lib/net/safeFetch`. Also note the current check-then-fetch has a DNS rebinding gap (assertPublicHttpsUrl resolves, fetch resolves again).
- F008 resolveClient (clients.ts:145-175): STILL PRESENT. prepareAuthorize (authServer.ts:144-185) resolves the client before `currentSessionUser()`. mcp_oauth_clients: client_id text PK, no expiry or cap (migration 20260627170000_create_mcp_oauth.cjs:34-44). Login redirect carries callbackUrl back to authorize, so deferring resolution until a session exists is flow-compatible.
- F009 evaluateAlertRules (shared/rmm/alerts/ruleEvaluator.ts:33-42 and contracts.ts:103-129,155-186): STILL PRESENT. Two `new RegExp` calls in the evaluator; schema validates only that it compiles. No `re2` in lockfile or node_modules (only safe-regex-test, unrelated).
- F010 gateway handle (server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:366-472): STILL PRESENT. `clearTimeout(timeout)` at line 408, `await resp.text()` at 409, JSON.parse, `Buffer.from(payload.body_b64,'base64')` at 472. Runner (ee/runner/src/http/server.rs:391-406) forwards body_b64 uncapped.
- F011-F014: packages/jobs/src/lib/handlers/extensionScheduledInvocationHandler.ts:68-79 `readResponseTextWithLimit` calls `resp.text()` first and measures afterwards. ee/server/src/lib/extensions/runner/backend.ts:141,149 and packages/product-ext-proxy/ee/runner-backend.ts:165 call `response.json()` on the runner reply.
- F015: non-atomic tryConsume callers: server/src/lib/inboundWebhooks/rateLimitConfig.ts:38, WebhookService.ts:1053, processWebhookDeliveryJob.ts:56, ee/server/src/lib/scim/handler.ts:94,139, microsoftWebhookHandler.ts:27, TenantEmailService.ts:356.

### Related observation, out of scope
- The ticket documents upload path buffers the whole multipart file (`ApiTicketController.uploadDocument` -> `TicketService.uploadTicketDocument` single Buffer) before storage; the ingest fixes bound the downstream copies but not that upstream buffer. Not a finding in these cards; leave as a note for a streaming-upload follow-up.

### Stored-regex audit (F009, F019), 2026-11-12
- grep for dynamic `new RegExp(` over shared/, packages/ and server/src found stored/provider-supplied patterns only in shared/rmm/alerts/contracts.ts (messagePattern superRefine ~line 119, isValidRegex ~line 186) and shared/rmm/alerts/ruleEvaluator.ts (lines 34 and 42). packages/predicates only builds fixed unicode regexes (unicodeLower.ts) and has no regex operator. Other hits are fixed literal patterns or zod `.regex()` on constants, not stored user regexes. Re-run the grep on current origin/main before closing F019 and record any new site here.

### F015 audit evidence (to fill during implementation)
- Record per caller (inbound webhooks, WebhookService, processWebhookDeliveryJob, SCIM handler x2, Microsoft webhook handler, TenantEmailService): enforced abuse limit or best-effort, decision, and the T015 test that covers it.

### Test coverage notes for review gaps
- T003 now also asserts session-id validation, staging root hiding and fresh-instance resume (F003). T004 covers unclassifiable binary claims and text-fallback formats (F004). T014 is a type-level test for F018. T015 is the per-caller atomic limiter test (F015). T016 guards stored-regex sites (F009, F019).

## Commands / Runbooks

- Verify against latest: `git fetch origin && git show origin/main:<path>`.
- Storage tests: `cd packages/storage && npx vitest run` (see tests/streamIngest.test.ts, tests/writeSession.contract.test.ts, src/testing/writeSessionContract.ts for the provider contract suite).
- Rate limiter tests: `packages/core/src/lib/rateLimit/__tests__/` (atomic.test.ts already has an eval double to extend).
- License tests: packages/licensing/src/lib/verify-license.test.ts.
- RMM tests: server/src/test/unit/rmmalerts/ruleEvaluator.test.ts, contracts.schema.test.ts.
- Gateway tests: server/src/app/api/ext/[extensionId]/[[...path]]/route.test.ts.
- Runner: `cargo test` under ee/runner.
- Migrations touching Citus-distributed or large tables: load the citus-migration-gotchas skill. mcp_oauth_clients is instance-wide (not tenant distributed), but confirm.

## Links / References

- Standards: docs/AI_coding_standards.md
- Source PRs: see the Source cards table in PRD.md.
- Shared SSRF-safe fetch: server/src/lib/net/safeFetch.ts; packages/core/src/lib/net/safeFetch.ts (image-oriented variant).
- Existing LEVERAGE markers touched: storage-ingest-pipeline, storage-artifact-origin (StorageService.ts).

## Open Questions

- RE2 engine choice (native `re2` vs WASM/pure-JS linear-time engine) given shared/ is bundled into the temporal worker dist. Decide in the first commit of F009 and record here.
- Cap values: license token max length, gateway response byte cap, CIMD cache capacity and TTL, per-address authorize rate. Pick defaults with headroom over legitimate use, make them constants with env override where the codebase already does that.


## Seattle repair inspection (2026-12-27)

The assigned checkout was clean at `ecd1fe7b1aa18183c29be6270870e53da6ee5051`, matching the local `origin/main` ref. The assigned branch has no draft commits, and the repository plan was absent. This copy preserves board plan `pl-05bc2a19` revision 1. All 19 feature flags and 16 test flags remain open. Recover the draft source and its verification evidence, or obtain authorization for a fresh draft. The assigned branch was fast-forwarded to local plan commit `16074a0601853e0cb1edf283e67d48f5ea957ccf`, which preserves all five plan files and the inspection evidence. The board run, local Git history and unreachable objects, and matching remote branches and pull requests yielded no recoverable draft. Draft Implementation remains suspended with `condition=null` until a draft revision or patch is available or a fresh implementation is explicitly authorized.

### Source inspection at the baseline revision

- F001–F003 are open. `packages/storage/src/ingest/pipeline.ts:54–70,189–200` still buffers a full sniff chunk and recopies pending multipart bytes. `packages/storage/src/providers/LocalStorageProvider.ts:112–137` still enumerates the parent directory during session cleanup.
- F004 is open for entity images. `packages/storage/src/StorageService.ts:407` routes other uploads through ingest, and `packages/storage/src/ingest/pipeline.ts:284` applies the MIME resolver. `packages/storage/src/ingest/mime.ts:69–85` checks the detected binary MIME and can store an allowed detected type that differs from the claim. Verify the precise mismatch and text-fallback cases in T004. The entity-image shortcut at `StorageService.ts:429–446` still uses the extension or declared MIME in the SVG and crop paths.
- F005 is open. `server/src/lib/api/rateLimit/enforce.ts:104–105` still calls the non-atomic consume. For F015, the existing atomic email path in `packages/email/src/TenantEmailService.ts:355–372` supersedes the original non-atomic site. It retains its availability policy and has existing live Redis coverage. Include `ee/server/src/lib/mcp/events/verification.ts:44` in the outstanding caller audit.
- F006 is open. `packages/licensing/src/lib/verify-license.ts:17,53–64` still memoizes verification results in a module-global map.
- F007–F008 and F016–F017 are open. `ee/server/src/lib/mcp/oauth/clients.ts:96–114` stops the timeout before reading the body. `ee/server/src/lib/mcp/oauth/authServer.ts:151,180,234,242` shows that both authorization preparation and submission resolve the client before looking up the session. The instance-wide cache schema in `ee/server/migrations/20260627170000_create_mcp_oauth.cjs:34–44` has no expiration or capacity control.
- F009 and F019 are open. The RMM scan found the same four dynamic constructions at `shared/rmm/alerts/contracts.ts:119,186` and `shared/rmm/alerts/ruleEvaluator.ts:34,42`. Broader source matches include inbound email rule evaluation, workflow transforms, form validation and Entra filtering. Those belong to other features. Engine choice and Temporal packaging verification remain open.
- F010–F014 are open. The gateway still clears the timeout before reading the response at `server/src/app/api/ext/[extensionId]/[[...path]]/route.ts:408–409`. Scheduled invocation measures after buffering in `packages/jobs/src/lib/handlers/extensionScheduledInvocationHandler.ts:70–79`. The runner forwards `body_b64` in `ee/runner/src/http/server.rs:392–397`. The canonical safe-fetch implementation is `shared/lib/net/safeFetch.ts:549–613` and the server file re-exports it. For F014, `packages/product-ext-proxy/ee/handler.ts:365–386` calls the backend execute method, which reads JSON and decodes the guest body at `packages/product-ext-proxy/ee/runner-backend.ts:165–172`. The static route at `server/src/app/runner/[[...path]]/route.ts:25–34` streams assets through a different method. The import and symbol scan found only tests calling `ee/server/src/lib/extensions/runner/backend.ts`. Confirm its production reachability before changing it.
- F018 is open. `packages/storage/src/StorageService.ts:158–178` accepts a general MIME string. The current call sites supply code-selected types and system-artifact origin in `server/src/app/api/migrations/price-books/route.ts:338–342`, `server/src/lib/migrations/snipeItJobCreation.ts:160–169`, `packages/jobs/src/lib/handlers/migrationPrepareHandler.ts:426–431`, `packages/jobs/src/lib/handlers/tenantExportHandler.ts:422–427` and `packages/jobs/src/lib/migrations/pullStorageSink.ts:88–93`. Use the current callers when verifying T014.

### Baseline verification

Existing tests passed on the baseline revision. These checks cover current behavior and provide no new-fix regression evidence.

| Existing suite | Passed |
| --- | ---: |
| Storage ingest, write-session contracts and provenance | 37 |
| Core atomic limiter | 20 |
| Tenant email rate limit | 4 |
| Tenant email rate limit against Seattle Redis | 2 |
| License verification | 9 |
| MCP OAuth clients | 8 |
| RMM contracts and evaluator | 46 |
| Safe fetch | 115 |
| Extension gateway | 5 |
| Scheduled invocation tenant-scope contract | 1 |
| **Total** | **247** |

The standard workspace DB lane failed during setup because test Postgres at loopback port 5472 refused the connection. The Redis-only email suite passed when selected with a temporary Vitest configuration that reused the email package aliases and opened no database connection. The OAuth migration and database-backed acceptance cases, planned tests T001–T016, project builds, TypeScript MIME assertions and Rust tests remain to be run against the recovered draft. Cargo was unavailable on the host.

The Seattle workspace source check passed at the baseline revision. The registered `dev-server` and a direct Tailscale readiness probe each reported HTTP 200. The existing production backend was ready, and dev mode was stopped. Wire Up already succeeded in run `d26e3d87-c35c-4d37-b47a-fc23c0aa121d`. The Compose snapshot separately showed `temporal-dev` exited with code 1.

## Draft implementation evidence (2026-12-27)

The work order authorizes implementation from `80138041d4161387726d36ef25587994326b0426`. The checkout's `origin/main` was `ecd1fe7b1aa18183c29be6270870e53da6ee5051`. The board copy and the committed source findings were left intact.

| Source finding | Resolution and evidence |
| --- | --- |
| Pipeline assembly (F001) | `openWriteSessionSink` fills and reuses one part buffer. It keeps a full part pending until another byte arrives. T001 counts copies and part buffers for a 64 MiB input and checks all eight receipts. |
| Sniff window (F002) | `sniffHead` passes exactly the first 4,100 bytes for a long stream, then forwards the untouched remainder separately. T002 covers a 16 MiB chunk and short and empty streams. |
| Local provider sidecar scan (F003) | A UUID session beneath `.alga-upload-staging` contains the part files and assembled temporary object. Size and applicable type are checked before rename. Validation failure and abort remove the affected session. A transient rename failure leaves the parts available for retry. T003 uses a real provider, 2,000 neighbor objects and a fresh provider instance. Sessions opened with the old sidecar layout need a fresh upload. |
| Upload MIME spoofing (F004, F018) | At `80138041d4`, `StorageService.ts:196-226` already validates regular uploads through the ingest pipeline. `documentActions.ts:2708-2711` already calls it and `attachDocument.ts:209-243` already uses the resolved storage type. The doc library also now uses the resolved type for its document record. The SVG shortcut at `StorageService.ts:429-449` accepted bytes by name or header. The new check parses the root with Saxes, including XML declarations, comments and supported doctypes, before either SVG storage or raster crop. T004 covers the residual, the restrictive MIME allowlist and the trusted text fallback. The ingestion decision is based on the sniff prefix. |
| Non-atomic API consumes (F005, F015) | All enforced callers perform one Redis EVAL, with the original bucket key and refill arithmetic. The API uses the same resolved policy for enforcement and headers, including per-context overrides. T005 runs 200 simultaneous requests using an interleaving double and real Redis. T006 exercises infrastructure failures, the API sentinel and corrupt-bucket recovery. T015 exercises the audited production caller paths. |
| License verification cache (F006) | The verifier rejects tokens above 16,384 characters before parsing. This gives roughly 50 times the space of the repository's representative signed tokens. A 256-entry LRU caches valid signed results for up to five minutes and honors the verifier's expiration tolerance. T007 covers 10,000 invalid inputs, pre-parse rejection, valid memoization, eviction and expiry. |
| CIMD fetch (F007, F011) | CIMD uses the shared pinned fetch with a 4-second total deadline, no redirects and a 64 KiB decoded limit. The pinned streaming fetch and trusted runner fetch share a byte-counted response reader. T008 covers DNS pinning, private-address refusal, compression, cancellation, stalls and a normal document. |
| OAuth cache growth (F008, F016, F017) | GET redirects to login with the original callback query. GET after login and POST before resolution require an authenticated session. PostgreSQL persistence serializes prune, count and upsert with grant activation through one transaction advisory lock at read committed isolation. T009 applies, rolls back and reapplies the migration, then tests the actual HTTP adapter and concurrent EE orchestration on PostgreSQL 16 and Citus 13 with real Redis. |
| Legacy RMM regex (F009, F019) | At `80138041d4`, `contracts.ts:119,186` and `ruleEvaluator.ts:34,42` were the dynamic RMM sites. The broader audit found dynamic expressions in inbound email rules, workflow transforms, Entra filters and schema/form validations outside RMM. `packages/predicates/src/unicodeLower.ts:8-9` compiles constant Unicode tables and has no authorable regex operator. T010 and T016 exercise bounded matching, consistent save/load rejection and the RMM source guard. A read-only workspace query found zero stored legacy patterns, so it supplies no production compatibility sample. |
| Runner response buffering (F010, F012–F014) | Gateway, scheduled job, product proxy and the EE sibling now read and cap decoded transport bytes before JSON parsing. The gateway and product paths check base64 length before decoding. Rust checks guest response size before serialization and reuse. T011, T012 and T013 cover the respective boundaries. |

### Durable OAuth policy

- The cache accepts up to 2,048 clients and 2,048 UTF-8 bytes per client ID. Rows expire ten minutes after metadata retrieval. Expiry does not extend on a cache hit. Existing rows derive their expiry from their prior last-seen timestamp until refreshed.
- A write prunes expired eligible entries, then evicts the oldest eligible rows when needed. Active grants protect their clients even after metadata expiry. The grant check and write share the cache lock. Re-consent cleanup releases the lock before taking its separate database connection.
- A new resolution fails with a bounded error if there is no eligible victim. Existing protected rows can refresh, including an installation that starts over capacity with legacy protected rows. It admits no additional client until eligible space is available.
- The separate source bucket allows 20 in a burst and refills one token every six seconds. It fails closed and returns 429 when consumption is denied. Source identity uses the last ingress-appended address and groups absent or invalid addresses into a shared bucket. This depends on ingress appending the peer address.
- The migration adds nullable expiry and indexes on coordinator-local tables. It has a down migration and does not change tenant distribution.

### Atomic caller audit

| Caller | Classification and policy | Evidence |
| --- | --- | --- |
| API middleware and document upload handlers via `enforceApiRateLimit` | API quota. Fail open only when Redis cannot enforce. | T005, T006 and handler regressions. |
| `checkInboundWebhookRateLimit` | Public ingress budget. Fail closed for unverified inbound work, including provider bucket names. | T015, inbound rate config tests. |
| `WebhookService.checkRateLimit` | Authorized outgoing test and delivery budget. Preserve availability on Redis failure. | T015. |
| `processWebhookDeliveryJob` | Background outbound delivery budget. Preserve availability on Redis failure and delayed retries on quota exhaustion. | T015, delivery profile and wait-limit tests. |
| SCIM source bucket | Pre-authentication credential verification budget. Fail closed with the existing unavailable response. | T015 and SCIM auth tests. |
| SCIM connection bucket | Authenticated provisioning budget. Fail closed with the existing unavailable response. | T015 and SCIM auth tests. |
| Microsoft email webhook GET/POST | Public source budget shared by handshake and notification ingestion. Fail closed. | T015 exercises the shared gate through GET. |
| `TenantEmailService.checkEmailRateLimit` | Already atomic at `80138041d4:packages/email/src/TenantEmailService.ts:364`. Preserve delivery availability on Redis failure while continuing to deny invalid bucket state. | T015 and the existing email gate tests. |
| MCP event verification | Quota before a callback request. Fail closed and retain the verification-specific bucket. | T015. |
| Extension gateway access | Already atomic at `80138041d4:packages/product-ext-proxy/ee/gateway/access.ts:242`. Preserve unavailable dependency handling. | Gateway tests and the existing live Redis atomic suite. |

No production caller remains on the non-atomic method. T015 fails on reintroduction. The legacy method remains available to the existing unit tests and compatibility callers outside the production invocation graph.

### MIME and runner reachability notes

- F018 revalidation found five current `uploadStream` call sites rather than the two named in the original plan. They are migration preparation, tenant export, pull-part storage, Snipe-IT feed staging and the price-book spreadsheet route. Each uses a code-chosen MIME from the narrowed type. The old multipart migration-upload route has been replaced. Resumable migration and records-import sessions derive MIME at authorization and pass explicit artifact provenance to local staging. T014 compiles the rejected header string and exercises legitimate AMP and JSON streams through the real local provider.
- The product proxy is reachable through the product entry for `/api/ext-proxy` and calls its execute backend at `80138041d4:packages/product-ext-proxy/ee/handler.ts:386`. No production import of `ee/server/src/lib/extensions/runner/backend.ts` was found. Its execute path nevertheless uses the same bound and is covered by the sibling test. The static asset methods at `80138041d4:packages/product-ext-proxy/ee/runner-backend.ts:178` and `ee/server/src/lib/extensions/runner/backend.ts:162` hand back the response stream with no buffering and have no production call sites. They remain outside the guest-response JSON read.
- Gateway defaults to a 16 MiB decoded guest-body limit, above its 10 MiB request limit. `EXT_RUNNER_MAX_GUEST_BODY_BYTES` configures the guest limit in both Node and Rust. `EXT_GATEWAY_MAX_RESPONSE_BYTES` can override the JSON envelope bound, which defaults to the base64 expansion plus 1 MiB. The Job scheduler keeps its existing 256 KiB default via `EXT_RUNNER_MAX_RESPONSE_BYTES`. The request and body share `EXT_GATEWAY_TIMEOUT_MS`, default 30 seconds.
- RMM pins pure JavaScript RE2JS 2.13.1 and bounds source length to 1,024 characters. The worker's standalone dependency manifest and lock include the engine. The emitted module loaded in plain Node after the normal Temporal build and packaging checks. Unsupported rules are skipped with a warning. [RE2JS engine documentation](https://github.com/le0pard/re2js)

### Review priorities

Review OAuth cache serialization and grant protection first, then the atomic availability policies, staging validation and cleanup, and enforcement of the runner and CIMD response bounds.

### Verification runs

- `npm -w @alga-psa/storage test` passed 112 tests. The separate resumable upload integration passed 48 tests across local storage and MinIO, including migration-source completion under a restrictive attachment allowlist.
- Server Vitest with `REAL_REDIS=1` and `EXT_GATEWAY_RATE_LIMIT_TEST_REDIS` set to the isolated Redis passed 358 tests across 23 files. That run covered safe fetch, CIMD, license verification, API and webhook budgets, the gateway and proxy, document ingest and RMM rules. After follow-up changes the focused CIMD/gateway run passed another 10 tests and the document and ticket adapter run passed 29 tests.
- `vitest run mcpOAuthClientCache.db.test.ts` passed both tests against isolated PostgreSQL 16 and both tests against Citus 13 with `TEST_DB_BACKEND=citus`. Both runs used real Redis. The test accepts explicit `TEST_RESOURCE_DB_URL` and `TEST_RESOURCE_REDIS_URL` overrides for isolation.
- EE Vitest with `vitest.unit.config.ts` passed 36 OAuth, SCIM and service-principal unit tests. EE Vitest with `vitest.integration.config.ts` passed all 12 scheduled-invocation tests.
- Workspace builds passed for Core, Storage, Shared and Licensing. Storage and Jobs typechecks passed. A targeted `tsc --noEmit` project including `storageProvenance.test.ts` passed the T014 type assertions. The normal `ee/temporal-workflows` build passed its package checks. Plain Node imported the emitted regex helper and checked ordinary matching and unsupported lookaround rejection.
- `cargo test --locked` ran under Rust 1.99 with the fixture `BUNDLE_STORE_BASE` set, since the host has no Cargo installation. The unit and native integration executables exercised 100 tests, including both guest-response cases and all seven Wasmtime smoke tests. The default container harness returned early for its two Docker tests when the Rust image could not reach the daemon. Both ran and passed separately using the compiled test executable with host Docker and networking.
- The original test Postgres port 5472 had no listener. Verification used isolated PostgreSQL on 5472, Citus on 5572, a vector database on 5473, Redis on 6472 and MinIO on 59747. No Alga PSA server startup, server mode change, workspace rebuild request, Wire Up replay or publication occurred.
- The existing EE OAuth grant lifecycle integration passed all five cases on the isolated database using an overlay with the two MCP OAuth migrations. The Documents workspace typecheck and the full server `tsc --noEmit` passed.
- The implementation is committed at `29511e71edcea23b32a1480b337ec2b953175b83`. Flags record 19 verified features and 16 passing planned tests. The branch remains local and unpublished.

## Review follow-up

The review baseline is `8597662bfe06d3203b81d7fda1e0962b7d8b2609`. Its F019 closure was incomplete. The original findings file and board plan still match their starting revision.

### Local publication

`LocalStorageProvider.delete` leaves destination directories in place. Local uploads reserve the final parent during begin and assemble under a different root, so deleting the last published sibling must leave that reservation usable by another provider instance. The publication marker is set before rename. A subsequent attempt can rebuild an assembled file still present after a transient rename failure. Once rename consumes that file, the original handle cannot publish it again. Successful publication retires the staging path before removing files, so partial removal cannot reopen a resumable handle. Retirement and cleanup failures are logged and do not reverse the successful result. A fresh instance can distinguish a published or closed handle, and the document session service treats those conditions as terminal. A cleanup failure can leave isolated staging data that needs later removal.

### F019 audit reconciliation

| Confirmed input | Decision and coverage |
| --- | --- |
| RMM saved conditions | Save and evaluation both use the shared compiler through the RMM wrapper. |
| Inbound email conditions, raw extraction and literal marker templates | Save and execution use the same case-insensitive compiler and 512-character cap. Numbered capture 1 and first or last template occurrence remain supported. Unsupported stored conditions do not match. Unsupported stored extractors produce no value. |
| Entra tenant defaults, legacy aliases, managed-tenant overrides and provider identity matching | Both settings panels, server validation and projection/sync filtering use the shared compiler. Incompatible stored patterns are skipped with a warning. |
| Workflow transform match, extract and replace | Resolved workflow inputs use the shared compiler. Case, multiline, dot-all and sticky behavior, named/numbered captures, offsets and replacement tokens are covered. The Unicode set flag and unsupported syntax are rejected. |
| Workflow run redaction key patterns | The patterns come from `tenant_settings.settings.workflowRunStudio` at baseline `ee/packages/workflows/src/actions/workflow-runtime-v2-actions.ts:1205-1215`. Compilation uses the shared engine. An incompatible old pattern masks all keys eligible for pattern-based redaction. |
| Authored form validation and workflow mapping schema patterns | The UI and server form validation share compilation with the form authoring check. The workflow designer uses the same engine for dynamic item constraints. Incompatible legacy form or designer constraints retain the existing invalid-pattern fallback. Schema property names compiled at baseline `ee/server/src/components/workflow-designer/workflowEntityLookupSuggestions.ts:45-72` now use literal matching with the same identifier boundaries. |
| Email fallback variable substitution | Baseline `packages/email/src/templateProcessors.ts:89`, `tenant/templateProcessors.ts:54`, `system/SystemEmailService.ts:267` and `lib/replaceTemplateVariables.ts:22` interpolated keys from template data. These are literal keys, including flattened paths. One literal lookup replaces the dynamic constructors and preserves literal values containing dollar signs. |

Pinned exclusions from the same baseline:

- Project search and highlighting escape queries before constructing expressions in `packages/projects/src/components/TaskCard.tsx:162-164`, `TaskListView.tsx:334-336`, `packages/projects/src/lib/searchUtils.tsx:20-23` and `packages/projects/src/lib/taskFilters.ts:60`. `packages/ui/src/components/SearchableSelect.tsx:105`, `ee/appliance/status-ui/app/page.tsx:408`, `ee/server/src/utils/chatContent.ts:135-136` and `packages/tickets/src/components/ticket/BatchDuplicateTicketDialog.tsx:264` also escape the input.
- `shared/workflow/expression-authoring/pathValidation.ts:18-20,50,61` uses escaped paths and constant token grammars. Temporal's `workflow-runtime-v2-interpreter.ts:180,196` escapes step identifiers and appends fixed path grammar. The template designer at `ee/server/src/components/workflow-designer/mapping/textTemplate.ts:28-57` restricts local names to identifiers and escapes all roots. The separate JSONata runtime invokes allowlisted helpers only. `shared/workflow/runtime/expressionEngine.ts:329-338,480-508` registers the helpers and rejects unapproved procedures. `expressionFunctions.ts:200-214` implements contains as literal substring matching. Tests pin rejection of JSONata's native regex-consuming match, replace, and split functions.
- `shared/lib/email/replyParser.ts:90,122,344-349,398,992-999` composes code-owned patterns, an alphanumeric tag capture and requested literal attribute names. The only production caller at `shared/workflow/actions/emailWorkflowActions.ts:1780` supplies reply content without replacing the signature marker patterns. The email branding expressions in `packages/email/src/branding/brandAssets.ts:39-41,227-241` use code-owned markup markers. The editor cleanup expressions in `packages/formatting/src/blocknoteUtils.ts:134-137` and `packages/tickets/src/lib/ticketRichTextHtml.ts:9-10` use fixed HTML fragments.
- `packages/email/src/branding/applyEmailPalette.ts:39-100` encodes escaped color tokens with a fixed whitespace grammar. `packages/email/src/branding/layoutFooter.ts:30-32` receives only code-owned fragments from `brandAssets.ts:218` and `orphanedSlogan.ts:76,84`. `packages/documents/src/lib/renderHtmlToPng.ts:155-161,221,333` compiles literal `src` and `alt` attribute names.
- `ee/server/src/lib/extensions/bundles/manifest.ts:96-122` derives the pattern prefix from a numeric wildcard version validated by the version grammar. `packages/predicates/src/unicodeLower.ts:8-9` compiles generated Unicode tables. The character classes in `packages/ui/src/lib/dateTimeInput.ts:256` and phone length in `packages/validation/src/lib/phone.ts:98` encode format data.
- The repository metadata reader at `server/src/lib/api/services/MetadataService.ts:435,682,719-725,758-783` matches checked-in controller and schema names. `server/src/lib/notifications/ticketCommentAttachmentEmail.ts:166,176` interpolates UUID identifiers into a fixed document URL grammar. Shared attachment extraction at `shared/lib/ticketCommentAttachments.ts:131` uses code-owned UUID and URL grammars. Native constructors in build scripts, static editor patterns and generated fixtures use code-authored expressions.

Regular expressions now follow the shared RE2JS subset. JavaScript-only backreferences, lookaround and Unicode set syntax are unavailable. Unicode folding and multiline anchors follow RE2JS behavior. The compiler also accepts at most 2,048 compiled instructions and 50 capture groups. Workflow searches that return several matches remain capped at 100,000 input characters and 1,000 matches. Inbound email uses repeated matching only for the generated literal-marker templates. The earlier RMM-only audit note is superseded by this table.

### Follow-up verification

- `npm -w @alga-psa/storage test` passed all 115 tests. T003 covers last-sibling deletion followed by fresh-instance completion, failure retiring published staging, and failure removing retired staging. The last two cases verify one successful publication and reject replay from a fresh instance.
- Server Vitest passed 235 tests in 12 files across RMM, inbound email, workflow transforms and expressions, forms, field validation and template processing. T016 checks the audited sources for native dynamic construction and exercises the compiled-complexity boundary at RMM save and load.
- EE Vitest with `vitest.unit.config.ts` passed 32 Entra and workflow field-lookup tests in five files and 47 `InputMappingEditor` tests in five files.
- Server Vitest passed all 51 cases in `documentUploadSessions.integration.test.ts` and `inboundEmailRules.clientMatchers.integration.test.ts` against isolated PostgreSQL 16 and MinIO. The isolated test containers were stopped after the run.
- Shared, UI, Forms and Email builds passed. The normal Temporal worker build and packaging checks passed. Plain Node loaded the emitted shared regex compiler and exercised case-insensitive capture, unsupported syntax and the capture limit. Workspace typechecks passed for Storage, Documents, Forms, UI, Email and Shared. The full server `tsc --noEmit` passed.
- The plan records 19 implemented features and 16 verified test entries, including the expanded F003/T003 and F019/T016 evidence. No application server was started, no workspace rebuild was triggered, and the branch remains unpublished.

## Document classification and local replay repair

The clean checkout, tracked branch and PR #5122 started at `19776499a94ac0473b7a7b6c6732aaea98803e6f`. The repository still records 19 implemented features and 16 implemented tests. The board plan is read-only. This follow-up supersedes the draft-recovery and unpublished status above.

- `0dd9bfa3d4c0428abdcd085c26aa788289f3d64f` checks the persisted local session state before part writes and completion. A publication marker with no assembled file identifies a consumed session and returns `WRITE_SESSION_PUBLISHED`. A missing staging directory returns `WRITE_SESSION_CLOSED`. A marker with the assembled file still present allows retry. The final rename remains atomic, and the cleanup continues to target only the session directory.
- `1cd3c9e34d10642d7866fc35475abaa4b3f5f02e` adds three `uploadDocument` cases for each of local storage and MinIO, using isolated PostgreSQL. Session identity, permissions, preview scheduling and external event publishing use the existing suite fixtures. Document and external-file writes, MIME classification and object storage run through the real implementations. The rejection cases assert the content-mismatch result and unchanged object, document and external-file inventories. The positive case declares `image/png; fixture=declared`, verifies that both database records contain detected `image/png`, and downloads the original PNG bytes.
- The ordinary upload path already selected and allowlisted detected content at `80138041d4:packages/storage/src/StorageService.ts:196-228`, `80138041d4:packages/storage/src/ingest/pipeline.ts:284` and `80138041d4:packages/storage/src/ingest/mime.ts:69-85`. The new action tests guard that path. The original residual regression was the entity-image SVG shortcut at `80138041d4:packages/storage/src/StorageService.ts:429-449`. The existing T004 SVG test still covers non-SVG content, the crop branch and genuine SVG with a preamble. Ticket ingest, conflicting MIME and text fallback tests remain in their existing suites.

### Review evidence for the ten source findings

Use the repaired head of PR #5122 when capturing review artifacts. The implementation and test references in this table are pinned by the two code commits above or by their parent `19776499a9` for unchanged sources. Fresh results are listed below. The earlier verification sections record the infrastructure and results for inherited checks.

| Source finding | Behavior to demonstrate | Test or code reference |
| --- | --- | --- |
| F001, multipart copy | A 64 MiB input emits eight correctly ordered parts while copying each input byte once and using one part accumulator. The copy counter catches repeated tail copies. | `packages/storage/tests/streamIngest.test.ts`, T001. |
| F002, MIME sniff window | A 16 MiB input sends only the 4,100-byte prefix to detection and forwards the remaining bytes intact. Short and empty inputs resolve at flush. | Same suite, T002. |
| F003, local staging cleanup | Complete and abort avoid shared-directory enumeration. Fresh providers resume valid sessions and isolate siblings. Validation prevents publication. Transient final rename failure permits a new part write and a second completion. Once publication succeeds, both replayed writes and completion fail, and surviving staging and published bytes are identical. | Same suite, T003 cases for validation and retry, last-sibling deletion and both cleanup failure phases. |
| F004, MIME spoofing | Upload genuine PNG through the library and compare the stored bytes and detected type. Submit HTML and an executable with the PNG declaration and observe the classification rejection and empty persistence delta. The existing entity-image case rejects spoofed SVG before storage and crop and still accepts genuine SVG. | `documentUploadSessions.integration.test.ts` T004 in both provider lanes, `ticketDocumentUpload.service.test.ts`, and the existing storage T004 cases. The prior main-path code pins are above. |
| F005, non-atomic limiter | An ordinary request consumes one token. A 200-request burst allows exactly the bucket size, including on an override, and corrupt state denies under both policies. Redis transport failure follows the configured open or closed policy. | `server/src/test/unit/api/atomicApiRateLimit.test.ts` (T005/T006), including the real Redis case enabled by `TEST_RESOURCE_REDIS_URL`. |
| F006, license cache | A valid token memoizes and expires. Oversized input is rejected before parsing, invalid inputs create no cache entries, and valid entries evict at capacity. | `packages/licensing/src/lib/verify-license{,.cache}.test.ts` (T007). |
| F007, CIMD response read | A small document resolves using the vetted address. Decoded oversized, endless or stalled bodies are cancelled within the configured bounds. A mixed public/private DNS answer is refused before connection. | `server/src/test/unit/api/mcpClientMetadataLimits.test.ts` (T008) and the shared safe-fetch tests. |
| F008, OAuth client store | Signed-out GET redirects and unauthenticated POST leaves no fetch or cache row. After sign-in the client persists. Concurrent insertions enforce the bound and preserve active-grant clients. Repeated resolution from the same source returns 429. | `server/src/test/integration/mcpOAuthClientCache.db.test.ts` (T009, migration up/down/up), plus the earlier grant integration. |
| F009, saved RMM patterns | Round-trip an ordinary legacy rule through editing and evaluate it. A nested repetition retains ordinary matching semantics. Unsupported saved patterns warn and fall through, and the save schema refuses unsupported constructs. | `server/src/test/unit/rmmalerts/{contracts.schema,ruleEvaluator}.test.ts` (T010/T016). No production compatibility sample was available in the earlier stored-rule inventory. |
| F010, gateway response read | A valid runner response preserves status, allowed headers and body. Over-limit and stalled responses are cancelled, and an oversized guest body is rejected before base64 decoding. | `server/src/app/api/ext/[extensionId]/[[...path]]/route.resourceLimits.test.ts` (T011). |

F011 shares the streamed byte counter and body deadline between T008 and T011. F012 uses the same boundary for scheduled invocation. The 12-case `ee/server/src/__tests__/integration/extension-scheduled-invocation.handler.integration.test.ts` covers normal execution and cancellation of oversized and stalled responses. F013 is covered by `guest_response_tests` in `ee/runner/src/http/server.rs` for an ordinary response and structured over-limit rejection. F014 covers the product proxy and EE sibling in `packages/product-ext-proxy/ee/__tests__/runnerBackend.logs.test.ts`; the preceding reachability notes pin the production execute path and the static asset exclusion.

F015 uses `server/src/test/unit/api/atomicRateLimitCallers.test.ts` and the caller audit above to cover each enforced production budget. F016 and F017 use the PostgreSQL/Citus and Redis assertions in T009 for eviction, grant protection and source throttling. F018 uses the T014 type assertions in `packages/storage/tests/storageProvenance.test.ts` and the real artifact streams in `streamIngest.test.ts`. F019 uses the T016 audited-source guard and the same save/load tests as F009. The expanded regex audit and its packaging evidence above cover the additional consumers.

The earlier Rust runner, Temporal packaging, Redis and OAuth migration results still apply. The repair changes only local provider session state, storage tests and the document upload test fixtures. Shared network readers, rate limits, OAuth schema and runtime, runner code, and regex and worker packaging have the same source and dependencies as the earlier verification. The isolated upload integration exercises the current storage dependency directly.

### Fresh verification commands

Run from the repository root unless the command changes directories.

| Command | Result |
| --- | --- |
| `npm -w @alga-psa/storage test -- tests/streamIngest.test.ts -t 'staging after publication'` | Baseline provider at `19776499a9` with the expanded test, 2 failed and 34 filtered. The retirement-failure case accepted both writes, overwrote part 1 and created part 2. The removal-failure case returned raw `ENOENT` on writes. |
| `npm -w @alga-psa/storage test -- tests/streamIngest.test.ts -t T003` | Repaired provider, 4 passed and 32 filtered. Both replayed writes and the second completion were rejected in each cleanup-failure case. The retirement-failure case compared the surviving directory entries and part bytes. Both cases compared the published bytes. The transient final rename case rewrote a part, then completed and returned the original bytes. |
| `npm -w @alga-psa/storage test` | 115 passed in 14 files, including provider contracts, storage ingest, entity images, MIME fallback and artifact provenance. |
| `npm -w @alga-psa/documents test` | 290 passed in 48 files. |
| `cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run src/test/unit/documentActions.upload.test.ts src/test/unit/api/ticketDocumentUpload.service.test.ts src/test/unit/api/ticketDocumentsUpload.contract.test.ts src/test/unit/documentUploadHandlers.bodyLimit.test.ts src/test/unit/documentUploadHandlers.rateLimit.test.ts` | 32 passed in five files. |
| `cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run src/test/unit/rmmalerts/ruleEvaluator.test.ts src/test/unit/rmmalerts/contracts.schema.test.ts` | 56 passed in two files. Includes ordinary saved-rule matching, compatibility when editing legacy rules, unsupported save/load cases and the audited-construction guard. |
| `npm run build -w @alga-psa/storage -w @alga-psa/documents` | Both package builds passed. |
| `npm run typecheck -w @alga-psa/storage -w @alga-psa/documents` | Both package typechecks passed. |
| `cp /tmp/alga-resource-server.tsbuildinfo /tmp/alga-5122-server-cached.tsbuildinfo && NODE_OPTIONS=--max-old-space-size=12288 ./node_modules/.bin/tsc -p server/tsconfig.json --noEmit --tsBuildInfoFile /tmp/alga-5122-server-cached.tsbuildinfo` | Full server project passed with the prior incremental cache. The default-heap and 8 GiB attempts exhausted their heaps before producing a result. For a cold check, omit the copy and point `--tsBuildInfoFile` to a fresh temporary path. |
| `./node_modules/.bin/tsc -p /tmp/alga-5122-test-types.json` | Passed. The temporary test project extends `server/tsconfig.json` with `noEmit: true`, `incremental: false` and no exclusions. Files are `server/src/test/integration/documentUploadSessions.integration.test.ts`, `packages/storage/tests/streamIngest.test.ts` and `packages/storage/tests/storageProvenance.test.ts`, with `server/src/types/**/*.d.ts` included. Its file paths are absolute. This includes the T014 compiler assertions. |
| `git diff --name-only -z 19776499a9 -- '*.ts' \| xargs -0 env NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/eslint --format json` | Repository ESLint passed with 0 errors and 33 warnings across the four changed TypeScript files. The new test's fixture lookups use the suite's existing non-null assertion style. |
| `git diff --check 19776499a9` and `git diff --cached --check` | Passed for the repair diff and staged commits. |

The focused type project exposed two fixture typing issues. The multipart copy assertion now sums the actual return values from `Buffer.copy`. The request fixture now infers a narrow `duplex` literal instead of casting to DOM `RequestInit`. The optional broader test typecheck also found existing mock typing errors in the untouched `documentActions.upload.test.ts`. That file passed in the runtime lane and was outside the focused type project above.

For the isolated upload integrations, use PostgreSQL 16 with pgvector and MinIO. The repair run started standalone disposable containers from `pgvector/pgvector:pg16` and `bitnamilegacy/minio:2025.4.22`, bound to loopback ports 55422 and 59422. Set the MinIO fixture access key and secret when starting it and pass the same credentials to Vitest. Use a fresh database name and bucket. The isolated PostgreSQL fixture used local trust authentication. The harness creates and migrates the test database and seeds its tenant fixture.

```sh
cd server
export SECRET_READ_CHAIN=env SECRET_WRITE_PROVIDER=env
export TEST_DB_NAME=resource_5122_test DB_HOST=127.0.0.1 DB_PORT=55422
export DB_HOST_ADMIN=127.0.0.1 DB_PORT_ADMIN=55422 DB_USER_ADMIN=postgres DB_USER_SERVER=app_user
export DB_PASSWORD_ADMIN="${TEST_PG_ADMIN_PASSWORD}" DB_PASSWORD_SERVER="${TEST_PG_APP_PASSWORD}"
export STORAGE_S3_ENDPOINT=http://127.0.0.1:59422 STORAGE_S3_BUCKET=alga-resource-5122-test
export STORAGE_S3_ACCESS_KEY="${TEST_MINIO_USER}" STORAGE_S3_SECRET_KEY="${TEST_MINIO_PASSWORD}"
export ALGA_UPLOAD_MEMORY_REPORT=/tmp/alga-5122-memory.json
../node_modules/.bin/vitest run src/test/integration/documentUploadSessions.integration.test.ts \
  src/test/integration/documentUploadSessions.memory.integration.test.ts --maxWorkers=1
```

The final run passed all 55 tests. The six T004 cases passed with an image-only allowlist in both provider lanes. The 48 existing resumable cases passed, and the 256 MiB MinIO upload grew peak RSS by 4.8 MiB against the test's 100 MiB ceiling. The first run used mismatched MinIO fixture credentials, which prevented its MinIO suite from setting up. The rerun used matching credentials and ran every case. The disposable containers were stopped after verification.

### Prepare Human Review handoff

The historical guide at `http://100.126.162.126:8095/index.html` and its `walkthrough.webm`, `walkthrough.vtt`, `consent.webm` and `consent.vtt` returned HTTP 200. The HTML pins `19776499a9`. Use those artifacts as historical context for that revision. Prepare Human Review should pin the repaired PR head in the new guide, run the matrix above and capture updated evidence, starting with document classification, the retirement-failure replay and the successful transient rename retry. Include ordinary saved-rule editing and matching plus save/load behavior for unsupported legacy patterns. Leave the human approval gate in place. Browser walkthroughs, live deployed behavior on the repaired head and attachment to the review step remain unverified here.

The application server container retained its original ID, start time and restart count. The optional review application was left alone. The workspace source timer was stopped before committing. Seattle still started image reconciliation independently of the timer after the code commits. The reconciliation was cancelled during the image build, before replacing any app container. A runtime systemd drop-in now skips reconciliation while `$XDG_RUNTIME_DIR/alga-5122-review-hold` exists. When a workspace rebuild is authorized, Prepare Human Review can remove that marker and `$XDG_RUNTIME_DIR/systemd/user/alga-workspace-source.service.d/90-review-hold.conf`, reload the user daemon and start the source timer.

## Long SVG compatibility follow-up for PR #5122

Baseline `efe30e39720eb6e11b0eeae916221a5330287186`. SVG repair and regression coverage `d5d3b67488f2427a30d41be2092d206739fc3481`. Pin the refreshed guide to the published PR head that includes this record. The existing HTML guide and recordings for `efe30e3972` are historical evidence. All five plan files remain tracked. The implementation and test ledgers still contain 19 implemented features and 16 implemented test records.

### Review the long SVG cases first

T004 calls `StorageService.uploadFile` with real entity-logo options and a restrictive `image/*` upload policy. The two synthetic long SVGs use an XML declaration and a long preceding comment, or a long quoted attribute in the opening tag. Each puts the end of the root opening tag past byte 4,100. The red run at the baseline, with the new integration cases applied, passed 20 cases and failed exactly two. Local completion rejected both long SVGs with `UPLOAD_CONTENT_TYPE_REJECTED` and “File content is not SVG.” MinIO accepted both fixtures.

There are two checks to observe. The MIME sniffer receives at most 4,100 bytes. The SVG parser requires a complete opening tag with an SVG root. When the staged local prefix ends before the parser can decide, local completion continues that same UTF-8 decoder and Saxes parser from the remaining staged bytes. It stops on a root decision, invalid XML or the existing 5 MiB entity-image ceiling. This adds no whole-file buffer. Local validation still runs before the atomic rename. MinIO uses the entity-image content check before the write begins. A filename, MIME declaration or incomplete opening tag supplies no proof of an SVG root.

- Both providers preserve the exact bytes and persist `image/svg+xml` for the two long fixtures and ordinary SVGs with and without an XML declaration. The test downloads the object, compares it byte for byte and queries `external_files`. It also checks the S3 object Content-Type in the MinIO lane.
- The crop case produces a 256 × 256 WebP from the long-preamble SVG. A genuine PNG logo remains a PNG and persists its canonical MIME. HTML with and without a crop, an incomplete long root, an invalid SVG namespace and PNG declared as JPEG all return the content-type rejection. The tests compare object listings and file rows before and after each rejection.
- A direct local-provider T004 case splits a UTF-8 code point across the prefix boundary. It proves that valid staged bytes publish and an incomplete staged root leaves neither a published object nor a staging session. Both calls to the actual MIME sniffer receive exactly 4,100 bytes. T002 also observes the sniffer directly for a 16 MiB single chunk, a short input and an empty input, and compares the forwarded bytes.
- T003 exercises staged validation and isolated cleanup, last-sibling deletion, both post-publication cleanup failure paths and transient final rename retry. It checks that rejected part writes and completion preserve the published bytes and that retry succeeds after the transient rename failure.
- The six document-action T004 guards still compare detected PNG MIME and original bytes, and assert zero object, file and document deltas for HTML and executable bytes declared as PNG. They use the same PostgreSQL and provider lanes.

### Repeat the isolated checks

Use the PostgreSQL 16 pgvector and MinIO images and the fixture environment in the preceding runbook. This run used standalone disposable `pgvector/pgvector:pg16` and `bitnamilegacy/minio:2025.4.22` containers bound to loopback ports 55422 and 59422. The test DB used local trust auth, a fresh test database name and the harness's migrations and seed fixtures. MinIO used a dedicated bucket created by the harness and matching fixture credentials on the server and client. The local provider wrote to the harness's temporary directory. Set `SECRET_READ_CHAIN=env` and `SECRET_WRITE_PROVIDER=env` as above.

Run the red command in an isolated checkout of the baseline with only the new `documentUploadSessions.integration.test.ts` changes applied from the SVG repair commit. Run the green command with the repaired source.

```sh
cd server
../node_modules/.bin/vitest run src/test/integration/documentUploadSessions.integration.test.ts \
  -t 'entity image' --maxWorkers=1
ALGA_UPLOAD_MEMORY_REPORT=/tmp/svg-upload-memory.json \
  ../node_modules/.bin/vitest run src/test/integration/documentUploadSessions.integration.test.ts \
  src/test/integration/documentUploadSessions.memory.integration.test.ts --maxWorkers=1
```

| Fresh check | Result |
| --- | --- |
| Full PostgreSQL integration command above | 77 passed. Includes 22 entity-image cases, 6 document-action classification cases, 48 resumable cases and the 256 MiB MinIO memory guard at 4.6 MiB RSS growth against a 100 MiB ceiling. |
| `npm -w @alga-psa/storage test` | 116 passed in 14 files. Includes multipart copy accounting, exact sniff input, local staged SVG validation and T014 artifact provenance. |
| `npm -w @alga-psa/storage test -- tests/streamIngest.test.ts -t T003` | All 4 lifecycle cases passed. |
| `npm -w @alga-psa/documents test` | 290 passed in 48 files. |
| `cd server && SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run src/test/unit/documentActions.upload.test.ts src/test/unit/api/ticketDocumentUpload.service.test.ts src/test/unit/api/ticketDocumentsUpload.contract.test.ts src/test/unit/documentUploadHandlers.bodyLimit.test.ts src/test/unit/documentUploadHandlers.rateLimit.test.ts src/test/unit/rmmalerts/ruleEvaluator.test.ts src/test/unit/rmmalerts/contracts.schema.test.ts src/test/unit/storage/artifactMimePin.test.ts src/test/unit/api/atomicRateLimitCallers.test.ts --maxWorkers=2` | 99 passed in 9 files, including 56 RMM cases and the audited limiter caller guard. |
| `npm run build -w @alga-psa/storage -w @alga-psa/documents` and `npm run typecheck -w @alga-psa/storage -w @alga-psa/documents` | Both builds and both typechecks passed. |
| Server and focused test TypeScript commands from the preceding runbook | Passed. The server check reused the incremental cache and a 12 GiB V8 heap ceiling. The focused test project includes both expanded suites and the T014 compiler assertions. |
| `git diff --name-only -z efe30e3972 d5d3b67488 -- '*.ts' \| xargs -0 env NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/eslint --format json` | 0 errors and 60 warnings across the changed files. |
| `git diff --check efe30e3972` and `git diff --cached --check` | Passed. |

### Whole-plan evidence and running application checks

The preceding ten-finding matrix and F011–F019 paragraphs are the index for the full plan. Use these revision pins when reproducing it.

| Findings and additions | Evidence for the current review |
| --- | --- |
| F001 multipart copy, F002 sniffing, F003 staging, F004 MIME and F018 artifact provenance | Fresh T001–T004 and T014 evidence above. Use the matrix's pinned `80138041d4` references for the pre-existing main upload protections. |
| F005 atomic rate enforcement and F015 caller audit | Fresh T015 caller guard. Inherited T005/T006 live Redis burst, actual override and failure-policy checks in the matrix. |
| F006 license verification | Inherited T007 pre-parse cap, invalid-token cache exclusion, valid-token TTL and capacity coverage in the matrix. |
| F007 metadata reads, F008 authenticated resolution, F016 durable eviction and F017 source throttling | Inherited T008 decoded-byte and deadline checks and T009 PostgreSQL/Citus plus real Redis checks. The matrix pins signed-out behavior, capacity and active grants. |
| F009 saved rules and F019 shared matcher | Fresh T010/T016 ordinary saved-rule matching and editing, unsupported-pattern rejection on save and warning with fallthrough on load. The matrix retains the inherited audit and emitted Temporal matcher check. |
| F010 gateway, F011 shared reader, F012 scheduled invocation, F013 Rust runner and F014 sibling consumers | Inherited T011–T013 response, deadline and cancellation evidence and sibling backend tests in the matrix. The matrix includes pinned reachability evidence for the streaming static asset route. |

Inherited evidence applies to code and dependencies present at the baseline. The SVG repair touches the local staged-file MIME decision and the shared helper it uses. It moves the existing image ceiling to a shared constant and adds test coverage. Earlier rate limiter, license, OAuth, regex, response and runner checks are identified as inherited where they were not rerun.

Prepare Human Review owns the refreshed HTML guide and the running application checks. Once authorized to reconcile Seattle to the published head, verify the active web bundle revision and capture the real logo upload flows first. Compare retrieval bytes and MIME for both long fixtures, show the crop output and confirm invalid input leaves the existing image intact. Then cover ordinary document upload and retrieval, saved-rule editing and matching, signed-out versus authenticated OAuth consent, and the resource-limit and failure-policy checks in the matrix. The existing review URL and its revision-specific historical copy were preserved. This step ran no application or browser checks. The temporary Seattle source reconciliation hold was restored to prevent a commit-triggered build. The marker and user systemd drop-in paths, and the procedure to remove the hold when application verification is authorized, are in the preceding handoff.

## CI repair and merge of main during Prepare Human Review (2026-12-28)

CI on `93e8edde2e` failed checks that pass on main. The PR then conflicted with main at `5e22fa1bbb`. This round merged that revision and repaired the failures below. Limits and policies are unchanged.

| Failure on `93e8edde2e` | Cause | Repair |
| --- | --- | --- |
| Setup and Temporal worker images failed to build | `re2js` was declared only at the repository root. Those images install selected workspaces. | The compiler lives in `packages/predicates/src/linearRegex.ts`, which declares the engine. `shared` declares and bundles it, because the final worker image cannot resolve it from `shared/dist`. `shared/lib/linearRegex.ts` re-exports it, so consumers keep their import. |
| Two new package cycles | `ui` depended on `shared`. A product proxy test imported `ee/server`. | `ui` imports the matcher from `predicates`. The EE backend has its own copy of T012 in `ee/server/src/__tests__/unit/runnerBackend.resourceLimits.test.ts`. |
| Typecheck | Knex types omit `whereColumn`. | The active-grant subquery uses a constant `whereRaw`. |
| Migration lint | `20270101131318` (first committed as `20261227213732`, re-dated after main moved past it) built its indexes inside a transaction and had no column guard. | The migration runs without a transaction, checks for the column and builds both indexes concurrently. It is safe to run where the earlier version was applied. |
| Citus SQL guard | The allowlist entry for the old client upsert matched nothing. | Entry removed. |
| Gateway timeout audit | A fetch that rejected with `AbortError` was audited as `error`. | It is audited as `timeout`, as on main. |
| Rate limit, inbound email, webhook delivery, document association and gateway suites | Fixtures lacked an atomic `eval`, an initialized limiter, a resolved MIME or a readable body. | Fixtures updated. Assertions unchanged. |
| MCP event subscription suites from main | They consented to unregistered clients and ran without a limiter. A grant now needs a cached client, and callback verification is refused when the limiter is unavailable. | Fixtures register the client and stub an available limiter. |

The merge conflict was in `FieldSyncRules.tsx`. The resolution takes main's layout and keeps the bounded matcher. Main also added an invoice PDF export that streams a system artifact, so `application/pdf` joined `SystemArtifactStreamMime`. A scan of the merged tree found no production `tryConsume` caller and no other new stored-pattern site.

Run suites that use a live Redis with `REAL_REDIS=1`. Without it, `server/vitest.config.ts` replaces the client with a stub.

## Non-UTF-8 text and CSV uploads (2026-12-28)

Finding: the text fallback in `resolveUploadMime` required UTF-8 for `text/plain` and `text/csv`, so Windows-1252 and UTF-16 files that `origin/main` accepted were rejected (goal 4). Separately, `file-type` 21.3.4 reports the UTF-16LE BOM `FF FE` as `audio/mpeg`, which rejects those files before the text check. `origin/main` does the same.

Rule for declared `text/plain` and `text/csv`, with or without parameters:

- UTF-16 with a BOM must decode cleanly, with no NUL or disallowed control character.
- Any other bytes must contain no NUL or disallowed control byte. No encoding is assumed.
- Detected binary is still rejected. The one exception is `audio/mpeg` when the bytes start `FF FE` and decode as UTF-16LE text.
- Only the sniffed prefix of a long file is checked. A character split at that boundary is not an error.
- The allowlist applies to the declared type. JSON and SVG stay strictly UTF-8.

Still rejected although `origin/main` accepted it: text or CSV with NUL or disallowed control characters in the checked prefix, including BOM-less UTF-16.

Unchanged from `origin/main`: UTF-16LE with BOM declared as any other type (for example `application/vnd.ms-excel`, which some Windows browsers send for `.csv`) is still detected as `audio/mpeg`.

| Check | Result |
| --- | --- |
| New T004 cases before the fix | 8 failed: the three Windows-1252, three UTF-16 and two split-surrogate acceptance cases. |
| `npm -w @alga-psa/storage test` | 136 passed. |
| Storage typecheck and build, documents typecheck | Passed. |
| ESLint on the changed source and test files | 0 errors, warnings only. |
| `attachDocument.realIngest.test.ts`, `documentActions.upload.test.ts` | 18 passed. |
| `documentUploadSessions.integration.test.ts`, throwaway PostgreSQL and MinIO containers | 76 passed. |

## SVG entities, long ordinary SVG roots and mislabeled images (2026-12-28)

Baseline `83bf715b1e`. The branch refused three kinds of file that `origin/main` accepts (goal 4): Adobe Illustrator SVGs whose root uses DOCTYPE namespace entities, ordinary SVG uploads whose root tag ends past byte 4,100, and images declared as another image type.

### Rules

- One SVG root check, `packages/storage/src/ingest/svgRoot.ts`, serves the entity-image, ordinary, resumable and local-completion paths. It reads only as far as the root opening tag, in fixed 4,100-byte blocks, so chunking does not change the verdict. The entity path also still requires the whole file to be UTF-8 text.
- Internal general entities from the DOCTYPE internal subset are resolved for the root check. The first declaration wins. External and parameter entities are never loaded, so using one is an undefined entity. A parameter entity reference in the subset ends declaration processing. Stored bytes are never rewritten.
- A value that refers to any entity rejects the file, used or not, including `&#38;` and `&amp;`. Redeclarations of the five predefined entities are ignored. A value containing `<` cannot be used in the root tag but does not by itself reject the file.
- An upload declared as SVG whose root is undecided after the sniff window keeps holding bytes until it is decided, up to 5 MiB, so a rejected ordinary upload opens no provider session. file-type still receives at most 4,100 bytes. Larger files with an early root are accepted. Other declared types are unchanged.
- A declared raster image detected as a different allowlisted raster image is stored under the detected type. Logos, avatars and favicons keep their format list and conversion.

| Cap | Value |
| --- | --- |
| `MAX_SVG_ENTITIES` (declarations of any kind) | 512 |
| `MAX_SVG_ENTITY_NAME_LENGTH` | 128 characters |
| `MAX_SVG_ENTITY_VALUE_LENGTH` | 2,048 characters |
| `MAX_SVG_ENTITY_EXPANSION_LENGTH` (root tag, repeats included) | 16 KiB of characters |
| Root scan limit (`MAX_BUFFERED_IMAGE_BYTES`) | 5 MiB |

### Remaining differences from `origin/main`

Refused here, accepted there:

- Raster bytes declared as SVG or named `.svg`.
- Images declared as text, JSON or PDF, and non-image binaries (for example a PDF) declared as an image.
- Uploads declared as SVG that are not a UTF-8 SVG document, including UTF-16 SVG. Entity images also refuse non-UTF-8 bytes anywhere in the file.
- SVGs over the caps above, with an entity value that refers to another entity, or with no root within 5 MiB.

Known limits:

- Only the root tag is checked. Entity references in the body are not expanded, and `ATTLIST` default namespaces are not applied.
- A resumable upload of a mislabeled image records the detected type on the file row. On S3 the object's Content-Type keeps the declared image type, because the multipart upload is opened before any byte arrives.

### Results

| Check | Result |
| --- | --- |
| `documentUploadSessions.integration.test.ts -t T004` with the new cases, source at `83bf715b1e` | 26 failed, 64 passed: 13 on each provider (Illustrator, long ordinary roots, JPEG declared as PNG, the three resumable acceptances, recursive entity declarations). |
| `streamIngest.test.ts` with the new cases, source at `83bf715b1e` | 18 failed, 61 passed. |
| `documentUploadSessions.integration.test.ts` and `documentUploadSessions.memory.integration.test.ts` | 139 passed. 256 MiB MinIO upload grew RSS by 3 MiB. |
| `npm -w @alga-psa/storage test` | 158 passed. |
| `npm -w @alga-psa/documents test` | 290 passed. |
| Upload unit suites listed above, plus `artifactMimePin.test.ts` | 34 passed. |
| `attachDocument.realIngest.test.ts` | 9 passed. |
| Storage and documents build and typecheck, server `tsc`, focused test-type project | Passed. |
| ESLint on the seven changed TypeScript files | 0 errors, 82 warnings. |

The integration runs used disposable `pgvector/pgvector:pg16` and `bitnamilegacy/minio:2025.4.22` containers on loopback ports 55422 and 59422, with the runbook environment above and the workspace's `secrets/postgres_password` and `secrets/db_password_server` as the test database passwords. The containers were removed afterward. No browser or running-application check was made.

```sh
cd server
../node_modules/.bin/vitest run src/test/integration/documentUploadSessions.integration.test.ts \
  src/test/integration/documentUploadSessions.memory.integration.test.ts --maxWorkers=1
```

## Rate limiter recovery after a Redis outage (2026-12-28)

Baseline `94a3d38db6`. Found while preparing Human Review, by stopping Redis under the running app and calling the Microsoft email webhook.

- The shared node-redis client queues commands while it reconnects, so every limited request waited instead of getting its failure policy.
- After about three and a half minutes the client stops reconnecting and never reopens. `tryConsume` on `origin/main` then allowed everything. The fail-closed callers on this branch refused everything until the app restarted, even with Redis back.

### Rule

- `tryConsumeAtomic` applies the caller's failure policy at once when the client is not connected. The result carries `failure: 'unavailable'`.
- When the client has closed, or the first connection at startup failed, the next request opens a new one through the original getter in the background. Only one attempt runs at a time.
- A connection that is up but silent still waits. The limiter adds no command timeout.

### Results

| Check | Result |
| --- | --- |
| New limiter cases before the fix | 4 failed: both policies while reconnecting, replacement of a closed client, and Redis down at startup. |
| `packages/core/src/lib/rateLimit` | 27 passed. |
| Real node-redis client against a stopped and restarted Redis container | Both policies answered within 4 ms while Redis was down, and consumption resumed after the restart. |
| Core typecheck and server `tsc` | Passed. |

## Content type decides, not the label (2026-12-29)

Baseline `1261a9ff6b`. The rule refused any detected type that differed from the label and then exempted pairs. Each review round found another legitimate file (RTF as `text/rtf`, M4A as `audio/mp4`). It now accepts by default and refuses only the spoofs. This section replaces the two older "remaining differences" lists for classification.

### Rule (`resolveUploadMime`)

Detected non-textual type (container families are handled as before; the UTF-16LE false detection is described below):

1. The detected type must be allowlisted.
2. A type in the executable set is refused if the label claims another format. A claim is a label file-type can detect, any `image/*`, any textual type or `application/json`. The same type, `application/octet-stream` and labels outside that definition are accepted.
3. Under `text/plain` and `text/csv` the bytes must pass the plain-text check. Under `application/json` they must be UTF-8 text.
4. Otherwise the upload is stored as the detected type.

Executable set, by file-type's names: `application/x-msdownload`, `application/x-elf`, `application/x-mach-binary`, `application/java-vm`, `application/wasm`, `application/x-shockwave-flash`, `application/x.ms.shortcut`. Archives and documents are left out.

Nothing detected: unchanged, except that an `image/*` label file-type has no signature for is now accepted when the bytes are not text and do not open as markup. `origin/main` accepts EMF and WMF (`image/x-emf`, `image/x-wmf`); the branch refused them. This was not a review finding.

UTF-16LE read as `audio/mpeg` (file-type takes the BOM `FF FE` for an MPEG frame):

- Under `text/plain`, `text/csv` and `image/*` (SVG included), the detection is ignored when the head has the BOM and decodes cleanly as text.
- Under `image/*` it is also ignored when the bytes open as markup, so a NUL character or an odd byte count does not get HTML through.
- Other labels keep the detection: `text/html` and `application/vnd.ms-excel` are stored as `audio/mpeg` where allowlisted, and `application/json` is refused.
- Real MP3 bytes under an image label are stored as `audio/mpeg` where allowlisted.

"Opens as markup" means: an optional BOM, any whitespace or NULs, then `<`, any NULs, and a letter, `!`, `?` or `/`. NULs after `<` are skipped to catch UTF-16LE without a BOM.

The first version of this change (`f06af33642`) lacked both checks and accepted HTML that `1261a9ff6b` refused: UTF-16LE with a BOM under an image label, and markup with a NUL or control byte under an unknown image label.

The QuickTime and raster-image exemptions are gone. The entity-image branch passes no bytes to the rule, so a text label on a raster logo stays refused there.

### Alias audit

No label needed special handling: under `*/*`, the old `origin/main` rule and the new rule returned the same result for every pair below.

Real files (ffmpeg, ImageMagick, Ghostscript, system tools and fonts):

| Detected | Labels |
| --- | --- |
| `application/rtf` | `text/rtf`, `application/rtf`, `application/msword`, `text/richtext`, `text/plain` |
| `audio/x-m4a` | `audio/mp4`, `audio/x-m4a`, `audio/m4a`, `audio/aac`, `audio/mp4a-latm`, `video/mp4` |
| `video/mp4` (audio-only) | `audio/mp4`, `video/mp4`, `audio/x-m4a` |
| `audio/wav` | `audio/wav`, `audio/x-wav`, `audio/wave`, `audio/vnd.wave` |
| `audio/mpeg`, `audio/flac`, `audio/aiff` | `audio/mpeg`, `audio/mp3`, `audio/x-mp3`, `audio/mpeg3`, `audio/flac`, `audio/x-flac`, `audio/aiff`, `audio/x-aiff` |
| `audio/ogg`, `audio/ogg; codecs=opus` | `audio/ogg`, `application/ogg`, `audio/x-ogg`, `audio/vorbis`, `audio/opus` |
| `video/x-ms-asf`, `audio/x-ms-asf` | `audio/x-ms-wma`, `audio/x-ms-asf`, `video/x-ms-wmv`, `video/x-ms-asf` |
| `video/vnd.avi`, `video/matroska`, `video/webm` | `video/avi`, `video/x-msvideo`, `video/msvideo`, `video/vnd.avi`, `video/x-matroska`, `video/matroska`, `video/webm`, `audio/webm` |
| `video/x-flv`, `video/mp2t`, `video/quicktime` | `video/x-flv`, `video/flv`, `video/mp2t`, `video/mpeg`, `video/quicktime`, `video/mp4` |
| `application/gzip`, bzip2, xz, zstd | `application/gzip`, `application/x-gzip`, `application/x-compressed-tar`, `application/x-bzip2`, `application/x-bzip`, `application/x-xz`, `application/xz`, `application/zstd`, `application/x-zstd` |
| tar, ar, cpio, zip, SQLite | `application/x-tar`, `application/tar`, `application/x-gtar`, `application/x-archive`, `application/x-unix-archive`, `application/x-cpio`, `application/cpio`, `application/zip`, `application/x-zip`, `application/x-zip-compressed`, `application/x-compressed`, `application/x-sqlite3`, `application/vnd.sqlite3` |
| `font/ttf`, `font/otf` | `font/ttf`, `font/otf`, `font/sfnt`, `application/x-font-ttf`, `application/x-font-truetype`, `application/font-sfnt`, `application/x-font-opentype`, `application/vnd.ms-opentype` |
| `application/pdf`, PostScript, EPS | `application/pdf`, `application/x-pdf`, `application/postscript`, `application/ps`, `application/illustrator`, `application/vnd.adobe.illustrator`, `application/eps`, `image/x-eps`, `application/x-eps` |
| raster images | `image/x-png`, `image/apng`, `image/svg+xml` (PNG), `image/jpg`, `image/pjpeg`, `image/x-citrix-jpeg`, `image/x-bmp`, `image/x-ms-bmp`, `image/x-tiff`, `image/tiff-fx`, `image/vnd.microsoft.icon`, `image/ico`, `image/x-photoshop`, `application/x-photoshop` |

Signature bytes only, not complete files:

| Format | Labels |
| --- | --- |
| RAR, 7z, cab, pcap | `application/vnd.rar`, `application/x-rar`, `application/x-7z-compressed`, `application/x-7zip-compressed`, `application/x-cab-compressed`, `application/x-pcap` |
| WOFF, WOFF2 | `font/woff`, `application/font-woff`, `application/x-font-woff`, `font/woff2`, `application/font-woff2` |
| MIDI, AMR, HEIC, 3GP | `audio/midi`, `audio/x-midi`, `audio/mid`, `audio/amr`, `audio/3gpp`, `image/heic`, `image/heif`, `video/3gpp` |

The allowlist is applied to the declared label before any byte is read, as on `origin/main`, and to the detected type after. An allowlist naming only `audio/mp4` therefore still refuses an M4A, which is detected as `audio/x-m4a`.

### Remaining differences: `origin/main` accepts, this revision refuses

Found by running both rules over every file-type type, the labels above and sample contents.

1. A file detected as one of the executable set under a label claiming another format. This includes ordinary text that starts `MZ`, `FWS` or `CWS`.
2. Detected non-text bytes under `text/plain` or `text/csv`, and detected bytes that are not UTF-8 text under `application/json` (including UTF-16 with a BOM).
3. Undetected `text/plain` or `text/csv` with NUL or disallowed control characters in the checked prefix, including BOM-less UTF-16.
4. `application/json` that is not UTF-8, is invalid JSON (checked whole for short files, by first token for long ones), is newline-delimited JSON, or has disallowed control characters. The same applies to bytes detected as XML, vCard, calendar or VTT under that label.
5. `image/svg+xml` content with no SVG root: not an SVG, not UTF-8, over the entity caps, or no root within 5 MiB.
6. Text content under an image label file-type has no signature for, including the text formats XPM, XBM and ASCII PNM.
7. Undetected bytes under `image/jpg`, `image/pjpeg`, `image/vnd.microsoft.icon`, or a detectable type carrying parameters (`application/pdf; x=1`).
8. UTF-16LE with a BOM under an image label, when it decodes cleanly or opens as markup. `origin/main` stored it as `audio/mpeg`.
9. Content that opens as markup under an image label file-type has no signature for, even with NUL or control bytes.
10. Entity images only: `text/plain`, `text/csv` or `application/json` labels on raster bytes; raster bytes declared as SVG or named `.svg`; non-UTF-8 SVG.

### Accepted, worth knowing

- Under an unknown image label, only the opening of the sniffed prefix is tested for markup. Bytes that carry a NUL or control byte and do not open as markup are accepted and stored under that image type.
- An executable under a label file-type cannot detect and that is not image, text or JSON (`application/msword`, `audio/mp3`, `video/avi`) is stored as the executable type if that type is allowlisted. The branch already did this.
- An ASCII-only PDF or RTF labelled `text/plain` is text, and is stored as PDF or RTF.
- Existing limit, widened: a resumable S3 upload opens with the declared Content-Type and the file row records the detected type. Previously that differed for raster-to-raster, QuickTime and labels file-type does not know; it now differs for any accepted mismatch. The label must still pass the allowlist, and `getInternalReadUrl` is server-side only.

### Results

| Check | Result |
| --- | --- |
| Alias acceptance cases in `streamIngest.test.ts` against the `1261a9ff6b` rule | 8 of 13 failed, RTF and M4A among them. |
| UTF-16LE and markup cases against the `f06af33642` rule | 11 failed. |
| New document-action and resumable cases against the `1261a9ff6b` rule | 16 failed (RTF and M4A, both paths, both providers, both allowlists). |
| `npm -w @alga-psa/storage test` | 196 passed. |
| `npm -w @alga-psa/documents test` | 290 passed. |
| Five upload unit suites plus `artifactMimePin.test.ts`; `attachDocument.realIngest.test.ts` | 34 passed; 9 passed. |
| `documentUploadSessions.integration.test.ts` and the memory suite, disposable PostgreSQL and MinIO | 155 passed. |
| Storage and documents build and typecheck, server `tsc`, focused test-type project | Passed. |
| ESLint on the three changed TypeScript files | 0 errors, warnings only. |

Two assertions encoded the old rule and changed, both in `streamIngest.test.ts`: the "every other mismatch is still refused" loop, and the `text/html` row of the `audio/mpeg` exception test. No browser or running-application check was made.

## The allowlist judges the source upload, not converted bytes

Repair of `e89a60da48`, which refused valid images because of the format we convert them to (a JPEG avatar under `image/jpeg,image/png`, a JPEG logo under `image/jpeg`).

### Rule

- The allowlist judges what the user sent: its declared type and its detected type.
- Converted output (WebP from avatars and `cropRect`, PNG from raster logos and non-ICO favicons) skips the allowlist. `StorageService` still enforces the size limit (`UPLOAD_SIZE_LIMIT_EXCEEDED`), verifies for both providers that the bytes are the type claimed, and passes `origin: 'system-artifact'` on the provider call only.
- Pass-through images (SVG stored as is, ICO favicons) are the user's bytes, so the allowlist applies to their real type. An SVG about to be cropped gets the same source check.
- `resolveUploadMime`, the providers and the limits are unchanged.

### Provider caller audit

`LocalStorageProvider` checks assembled bytes against the allowlist unless the origin is `system-artifact`. `origin/main` has no provider check, and S3 has none here either. Callers of `provider.upload` without an origin therefore regressed on local storage under a restricted allowlist.

| Caller | Decision | Reason |
| --- | --- | --- |
| `billing/.../pdfGenerationService.ts` | exempt | PDF we generate. An image-only allowlist blocked invoice and quote PDFs. |
| `billing/.../checkoutAcceptanceReceiptService.ts` | exempt | PDF we generate. |
| `shared/services/email/inboundEmailSourceStager.ts` | exempt | Raw inbound email kept as the authoritative source. |
| `workflow-worker/.../registerEmailAttachmentActions.ts` | exempt | Restores main. See the gap below. |
| `co-managed/src/archiveFiles.ts` | exempt | Hash-verified archive copy of a file already accepted. |
| `jobs/.../apply/workspaceAppliers.ts` | exempt | Migration attachment with a verified digest. |
| `conversations/src/files/inboundMessageFile.ts` | exempt | From main. The inbound importer has already checked the content against the list for its origin, which is wider for body images. |
| `conversations/src/files/storage.ts` | keep the check | User upload. |
| `server/src/lib/co-managed/conversationAttachments.ts` | keep the check | User upload. Also carries thread-disclosure copies (`discloseTicketThread.ts`). |

No other direct caller was found. The other write paths already declare provenance: `uploadStream`, the inbound artifact ingest (`allowedMimeTypes: null`) and migration-source sessions. Document ingest, resumable sessions and the workflow URL attachment are user uploads and keep the check.

Gap, present on `origin/main`: the worker's `process_email_attachment` actions never apply the attachment allowlist to sender attachments, on either provider. The sibling in `processInboundEmailArtifacts.ts` checks the declared type before persisting. Not changed here.

Limit, present on `origin/main`: `recropEntityLogo` resubmits a stored, already converted PNG as a new source, so a JPEG-only allowlist refuses the recrop.

### Remaining differences: `origin/main` accepts, this revision refuses

Adds to the list above, which stands.

11. Restricted allowlist, entity images: a raster source whose detected type is not allowed, even when its label is.
12. Converted output over the size limit (main does not check the converted bytes).
13. An `application/octet-stream` `.svg` with a crop when `image/svg+xml` is not allowed (main checked only the label and the WebP output).
14. Restricted allowlist, local storage, conversation attachments and their disclosure or publication copies: content is judged at the provider, not only the declared type.

### Results

| Check | Result |
| --- | --- |
| New T004 cases against `e89a60da48` source | 13 failed, 46 passed: the five accepted conversions and the cropped octet-stream SVG on both providers, and inbound staging on local. The PDF case drives the provider directly and passes on both. |
| `documentUploadSessions.integration.test.ts` and the memory suite, disposable PostgreSQL 16 and MinIO | 214 passed. 256 MiB upload grew peak RSS by 7.3 MiB. |
| `@alga-psa/storage` / `@alga-psa/documents` suites | 197 / 290 passed. |
| `artifactMimePin`, `invoicePdfExport`, `invoiceEmailHandler` unit suites | 49 passed. |
| Billing PDF and filing tests; `shared/services/email/__tests__` | 57 passed after updating one exact upload-argument assertion; 675 passed. |
| `assetCheckoutAcceptanceLink`, `emailAttachmentIngestion`, `coManagedDepartureArchive.db`, `ampWorkspace.db` | 15, 16, 16 and 21 passed. |
| `packages/co-managed`; `packages/jobs/src/lib/migrations`; `workflow-worker/src/__tests__` | 822 passed and 4 skipped; 61 passed; 16 passed. |
| Build and typecheck: storage, billing, jobs, shared; co-managed typecheck; workflow-worker build; server `tsc`; focused test-type project | Passed. |
| ESLint on the 14 changed TypeScript files | 0 errors, 260 warnings. |

For the database suites outside the upload harness, set `TEST_DB_PORT` to the throwaway port. `ampWorkspace.db.test.ts` also needs `AMP_WORKSPACE_TEST_DATABASE` naming a migrated `amp_*_test` database (cloned here from the upload suite's). No browser or running-application check was made.

## Second merge of main (2027-01-01)

Main conflicted after #5046 landed, which bounds RMM alert rule patterns on its own matcher.

- RMM rules now use main's files unchanged: `legacyMessagePattern.ts`, `conditionsInput.ts`, `contracts.ts` and `ruleEvaluator.ts`. This branch's `legacyRegex.ts` is gone. Main's version also keeps old rules readable, marks them in the rule list, and limits the work one alert may cause.
- The other audited patterns (email, Entra, workflows, forms) keep `packages/predicates/src/linearRegex.ts`.
- Two limits differ between the matchers: RMM patterns may be 512 characters, others 1,024 unless stated. RMM patterns are limited by program size and not by capture group count.
- `scimLastAdmin.integration.test.ts` came from main and mocked `tryConsume`. SCIM on this branch calls `tryConsumeAtomic`, so the mock was updated.
