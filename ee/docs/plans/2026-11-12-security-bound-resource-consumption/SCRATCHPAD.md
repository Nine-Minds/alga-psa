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
