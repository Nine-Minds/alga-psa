# Scratchpad — Inbound ingress authenticity and webhook secrets

- Plan slug: `2026-11-12-security-inbound-ingress-authenticity-and-webhook-secrets`
- Created: `2026-11-12`

## What This Is

Rolling log for the consolidated inbound-ingress security project (12 source cards, 14 findings). `source-findings.md` is the verbatim source of truth for every finding; do not edit it. Re-check every finding against current code before changing anything.

## Triage against main (2026-11-12, main at 88c634d5b5)

Method: read the code at each cited location. "Present" means the described flaw is still visible on main. Line numbers have drifted from the source cards.

| Feature | Finding | Status on main | Notes |
| --- | --- | --- | --- |
| F001 | Stripe legacy fan-out | Present | `payments.ts` ~164-189: legacy route calls `listEnabledStripeTenants()` and `resolveSignatureCandidates` does `Promise.all(others.map(tenantSecret))` before any verification; `req.text()` unbounded; no limiter. Route is `server/src/app/api/webhooks/stripe/route.ts` re-export; middleware.ts:211 exempts it from API auth. |
| F002 | createInboundDelivery stores secrets | Present | `deliveryPersistence.ts` stores `requestPath` verbatim and `filterInboundWebhookHeaders` (static list: authorization, cookie, set-cookie, proxy-authorization, x-api-key) keeps `x-alga-signature` and custom signature headers. |
| F003 | Forged ARC in list rewrite | Present | `listRewriteSender.ts` `authResultsTrustDomain` concatenates `authentication-results` and `arc-authentication-results` from the header bag (`extractHeaderBag`, first occurrence) with no seal/authserv validation. |
| F004 | AuthAs Internal | Present | `senderAuthVerification.ts` `isMicrosoftIntraOrgSender` checks provider and `AuthAs=Internal` only; used as OR in `processInboundEmailInApp.ts` ~969-972, 1077 and `resolveSenderContact`. |
| F005 | Gmail duplicate headers | Present | `shared/.../GmailAdapter.ts` ~742-753 `headers.reduce` overwrites duplicates (last wins). Two more copies with the same pattern: `server/src/services/email/providers/GmailAdapter.ts:~637` and `packages/integrations/src/services/email/providers/GmailAdapter.ts:~630` (F030). `MicrosoftGraphAdapter.ts:~1041` has the identical reduce (F028, extra finding class). |
| F006 | Microsoft webhook DoS | Present | `microsoftWebhookHandler.ts` `requestIp` uses leftmost XFF then x-real-ip; `request.text()` unbounded; `payload.value` iterated with a transaction per notification; empty/non-JSON bodies are acknowledged 200. |
| F007 | getSourceIp leftmost | Present | `requestProcessor.ts` ~348-351; test T035 in `server/src/test/unit/inboundWebhooks/requestProcessor.test.ts` expects leftmost (`203.0.113.42, 198.51.100.10` authenticates as .42) and must be rewritten. |
| F008 | Path token in delivery path | Present | `requestPath = pathname + url.search` at ~line 62, passed to every `createInboundDelivery` including the rejected-auth/unknown-webhook branch. |
| F009-F011 | NinjaOne free-form card | Present | `webhookHandler.ts` ~168-184 `JSON.parse(result.settings)` with `catch -> {}`; `route.ts` ~91-124 auth only `if (webhookSecret)`. Secret is written into settings JSONB by `ee/server/src/app/api/integrations/ninjaone/callback/route.ts` (~345, 436). |
| F012 | IMAP/raw Authentication-Results provenance | Present, partially mitigated | `unifiedInboundEmailQueueJobProcessor.ts` ~359-377 now keeps duplicate headers in wire order joined by newline and `verifySenderAuthentication` takes only the first block; reserved `x-resolved-*`/`x-list-*` are stripped. Still no provider-specific authserv-id validation and wire AR from raw MIME is still authoritative, so the core finding stands. verifyFirst. |
| F013 | Thread-header fallback admission | Present (verifyFirst) | `handleThreadedReply` ~1391-1444: watcher and one-off recipient accepted on raw From without `contactSenderTrusted`; internal user accepted via `matchedSenderIsInternalUser` which depends on sender-auth in `resolveSenderContact` but no live ticket permission check seen. Confirm the permission gap precisely before fixing. |
| F014 | findIntegrationForWebhook JSONB | Present | Same code as F009; settings typed `string \| null`. |
| F015 | Quote decision clientIp | Present | `server/src/app/api/quote/[token]/decision/route.ts:18-21` leftmost XFF then x-real-ip; limiter in `quoteAccessLinks.ts` uses `RateLimiterMemory` keyed by that ip and by token hash. |
| F016 | mapInboundDelivery returns raw path/headers | Present | `inboundWebhookActions.ts` ~267-277; replay at ~1094-1110 reuses stored path/headers/body. |

No finding looked already fixed. `verifyFirst: true` is set on F012, F013 and on extra features whose premise needs confirmation (F028, F029, F030, F034, F038).

## Decisions

- (2026-11-12) One feature per source finding; the free-form NinjaOne card is split into three features (normalization, fail-closed, preserved behavior) that all cite its card id.
- (2026-11-12) Rightmost-hop resolver lives in a shared package so `packages/integrations` and `packages/billing` can use it; `publicEndpoints.getClientIp` already documents the contract and becomes a delegate.
- (2026-11-12) Prefer typed evidence from trusted adapters over cryptographic ARC validation; ARC chain validation is an open question, not planned work.

## Discoveries / Constraints

- Existing pattern worth reusing: `ee/server/src/lib/scim/handler.ts` caps bodies by declared length then actual bytes and rate-limits by rightmost hop via `TokenBucketRateLimiter`.
- Many other routes still use leftmost XFF (SSO discover/resolve, mobile auth, share links, appointment request, licence-count, forced 2FA, platform audit, ext-bundles, v1 auth verify, `packages/auth/src/lib/ipAddress.ts`, `server/src/lib/auth/ipAddress.ts`). Out of scope; F040 adds LEVERAGE markers.
- Three Gmail adapter copies exist (shared, server/src/services, packages/integrations/src/services); confirm which are live before fixing so none keep the overwrite behavior.
- Replay (`replayInboundDelivery`) does not re-run auth; it dispatches stored body and headers, so scrubbing credential material should not break it, but verify handler mappings do not read the signature header.

## Commands / Runbooks

- Find remaining leftmost XFF users: `git grep -niE "x-forwarded-for|x-real-ip|cf-connecting-ip" -- '*.ts' '*.tsx' ':!*test*'`.
- Behavior-test the NinjaOne settings parse using the real node-postgres JSONB parser (returns an object) rather than a JSON string fixture; a string fixture hides the bug.
- Existing test locations: `server/src/test/unit/inboundWebhooks/` (requestProcessor, deliveryPersistence, headerFilter, authVerifier).

## Links / References

- Source cards and PRs: see the Source cards table in PRD.md.
- Key files: `server/src/lib/inboundWebhooks/*`, `server/src/lib/actions/inboundWebhookActions.ts`, `shared/services/email/processInboundEmailInApp.ts`, `shared/services/email/unifiedInboundEmailQueueJobProcessor.ts`, `shared/lib/email/{listRewriteSender,senderAuthVerification}.ts`, `packages/integrations/src/webhooks/{stripe,email}/`, `ee/server/src/app/api/webhooks/ninjaone/route.ts`, `ee/server/src/lib/integrations/ninjaone/webhooks/`.

## Open Questions

- See PRD "Open Questions" (trusted IMAP authserv-id configuration, ARC validation need, proxy hop contract, Stripe legacy route retirement).

## Test coverage additions (2026-11-12 review pass)

- T001/T003/T029 cover F007 at both unit and webhook level, including spoofed X-Real-IP with no usable X-Forwarded-For.
- T025 covers F039 oversized quote-decision body (413 before tenant discovery/DB work).
- T026 covers F012 forged raw Authentication-Results on the cm2/co-managed admission path (contactAttributionTrusted false, not admitted).
- T027 covers F034/F013 co-managed authorizer denial on thread-header replies.
- T028 covers F014/F037 webhook re-registration only for rotated NinjaOne integrations (mocked NinjaOne client).

## Gap review pass 2 (2026-11-12)

- Decision: path-token rotation is implemented (F041, T030), not downgraded to a runbook. F025 now points at it.
- Decision: legacy Stripe route retirement is a required deliverable (F043, T032); keyring F021 is explicitly transitional.
- F042/T031: empty, non-JSON and non-object Microsoft webhook bodies must return 4xx; today they get a 200 acknowledgement.
- F044/T033 pins the contact case on the thread-header path; F035/T018 cover watchers and one-off recipients.
- F045/T034: wire Authentication-Results and ARC headers must be absent from the header bag passed downstream.
- F046/T035: non-mx.google.com first Authentication-Results gives evidence none (no fallback to later headers); each importable Gmail adapter copy is covered. F047/T036: positive trusted-IMAP-authserv-id case.
- Runbook order: scrub migration, then F041 rotation, then notify webhook owners of new tokens.

## Draft implementation baseline

The assigned branch started clean at `ecd1fe7b1a`. GitHub main was fetched at `c1a95207cf54bfe666fb048ed57d825553d26224`. The assigned branch stayed on its supplied base. The main diff adds inbound write-origin tracking and changes an inbound webhook dispatcher, but the checks below apply to both baselines. Line references in this section refer to the assigned baseline.

| Findings | Baseline check |
| --- | --- |
| F001, F021–F022, F043 | `packages/integrations/src/webhooks/stripe/payments.ts:164–176` read the whole body and enumerated Stripe tenants before verification. `paymentsSignature.ts:104–118` resolved secrets in parallel. |
| F002, F008, F016, F023–F026, F041 | `server/src/lib/inboundWebhooks/requestProcessor.ts:63` captured the full query. `deliveryPersistence.ts:35` used the static header filter. `server/src/lib/actions/inboundWebhookActions.ts:270–288` returned the stored request fields. |
| F003, F045 | `shared/lib/email/listRewriteSender.ts:71` scanned both wire authentication and ARC. The typed evidence in the normal attribution gate did not protect list rewrite recovery. |
| F004, F031–F032 | `shared/lib/email/senderAuthVerification.ts:187` accepted the Exchange organization stamp. `shared/services/email/processInboundEmailInApp.ts:1171–1179` used it for attribution. Receiver-attested principal binding is now mandatory for Microsoft internal attribution. |
| F005, F012, F027, F030, F046 | The November shared Gmail duplicate-overwrite premise was already fixed at `shared/services/email/providers/GmailAdapter.ts:758–782`. The main processor already used typed evidence at `shared/services/email/processInboundEmailInApp.ts:1153`. The sibling implementations still reduced to one value at `server/src/services/email/providers/GmailAdapter.ts:645` and `packages/integrations/src/services/email/providers/GmailAdapter.ts:638`. Both import paths now re-export the shared adapter. |
| F028–F029, F047 | Graph still used a last-value reduction at `shared/services/email/providers/MicrosoftGraphAdapter.ts:1135`. Configured first-assertion IMAP provenance already existed at `shared/services/email/unifiedInboundEmailQueueJobProcessor.ts:779`, and the durable pipeline used the same receiver config. The residual exposure came from list rewrite and the unsanitized downstream bag. |
| F006–F007, F017–F020, F042 | `packages/integrations/src/webhooks/email/handlers/microsoftWebhookHandler.ts:21,114,144` keyed on the first hop, read the whole body, then opened transactions for the notification loop. `server/src/lib/inboundWebhooks/requestProcessor.ts:354–356` also used the first hop and an alternate header. |
| F009–F011, F014, F036–F038 | `ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts:184` parsed native JSONB as a string. `ee/server/src/app/api/webhooks/ninjaone/route.ts:77,100` disclosed the missing mapping and made authentication conditional on a configured secret. |
| F013, F033–F035, F044 | `shared/services/email/processInboundEmailInApp.ts:1864–1877` admitted watchers and one-off recipients without trusted attribution. Internal admission lacked current ticket read and update checks. Native tokens and thread-header replies now use the same ticket reply gate. The co-managed delivery provider shares the record authorizer with cm2. |
| F015, F039–F040 | `server/src/app/api/quote/[token]/decision/route.ts:18–21` chose the first hop or alternate header. The quote decision service and acceptance rendering use the recorded address. The listed unrelated consumers carry follow-up markers. |

## Draft decisions

- The route guard uses the atomic Redis bucket and rejects requests when the bucket backend is unavailable. It caps the body before tenant discovery. The quote route retains its generic invalid-link response when the address budget is exhausted.
- Unauthenticated NinjaOne requests have a uniform 401. A tenant-qualified URL authenticates before mapping lookup. A valid credential for a tenant-qualified but unmapped organization still receives the original no-processing acknowledgement.
- Configured IMAP receiver trust is mandatory for sender attribution. The existing independently verified DKIM evidence can support contact attribution only within that receiving boundary. Explicitly configured ARC gateway contact mode verifies the existing seal before deriving contact evidence from original MIME. List rewrite never consults wire ARC.
- Microsoft internal evidence requires a named receiver assertion, matching mailbox or SMTP-auth principal, and a compatible verdict. The fixture attestation syntax is an explicit receiver contract. Stock Exchange/Graph emission of that proof remains unverified.
- Historical delivery query strings are removed even when a webhook's configured query name has changed. New path-token deliveries retain the pathname, body, non-secret headers, and unrelated query parameters. The read boundary strips query strings whose history it cannot verify. Rotation changes the active vault pointer atomically with the audit row. The previous pointer is no longer accepted for authentication.
- The Stripe snapshot refresh is startup and timer driven, with immediate same-process invalidation on payment settings changes. Other replicas see changes on refresh. Signed per-tenant delivery semantics remain covered by the existing route suite.

## Test traceability

Paths below are relative to the checkout. The original feature-to-test links remain in `features.json` and `tests.json`.

| Tests | Behavioral files |
| --- | --- |
| T001–T002 | `server/src/test/unit/inboundWebhooks/publicIngress.test.ts`, `ee/server/src/__tests__/unit/scimAuthentication.test.ts` |
| T003–T004, T029 | `server/src/test/unit/inboundWebhooks/requestProcessor.test.ts` |
| T005–T009, T030 | `server/src/test/integration/inboundWebhooks/credentialProtection.db.test.ts`, `server/src/test/unit/inboundWebhooks/inboundWebhookRestApiRoutes.test.ts` |
| T010–T011, T031 | `server/src/test/integration/microsoftWebhookUnifiedQueue.integration.test.ts` |
| T012–T013, T032 | `packages/integrations/src/webhooks/stripe/__tests__/paymentsRoutes.test.ts`, `server/src/test/unit/inboundWebhooks/legacyStripeKeyring.test.ts`, `server/src/test/unit/inboundWebhooks/legacyStripeReadiness.test.ts` |
| T014, T035 | `server/src/test/unit/email/GmailAdapter.getMessageDetails.test.ts` |
| T015–T017, T034, T036 | `server/src/test/unit/email/inboundSenderEvidence.test.ts`, `shared/services/email/__tests__/senderAuthProvenance*.test.ts` |
| T018–T019, T026–T027, T033 | `server/src/test/integration/inboundWebhooks/emailReplyAdmission.db.test.ts` |
| T020–T022 | `server/src/test/unit/inboundWebhooks/ninjaOneIngress.test.ts` |
| T023, T028 | `server/src/test/integration/inboundWebhooks/ninjaOneWebhookRemediation.db.test.ts` |
| T024–T025 | `server/src/test/unit/inboundWebhooks/quoteDecisionIngress.test.ts`, `server/src/test/integration/quoteLinkDecision.integration.test.ts` |

## Verification in Seattle

- `TEST_DB_NAME=ingress_security_draft VITEST_RECYCLE_FORKS=1 vitest run --coverage.enabled=false --maxWorkers=1 src/test/integration/inboundWebhooks/{emailReplyAdmission,credentialProtection,ninjaOneWebhookRemediation}.db.test.ts src/test/integration/quoteLinkDecision.integration.test.ts` from `server/` with loopback PostgreSQL and local credential paths passed 32 tests. The fixtures exercised real persistence, migration reruns, Stripe-independent quote decisions, real ticket RBAC, co-managed admission and NinjaOne registration with a mocked provider client. Citus was unavailable locally.
- `vitest run --config vitest.unit.config.ts src/__tests__/unit/scimAuthentication.test.ts` from `ee/server/` passed six tests.
- The first focused run passed 409 assertions. Its one failed source check observed an in-progress local edit, which was corrected before the clean rerun.
- The first broad run surfaced fixtures based on the previous admission and header behavior. A follow-up run still found failures in older reply and gateway suites. See the final verification below for current results and gaps.
- The initial `npm run build:ce` hit a Turbopack permission error under the protected local `secrets/tenants` directory. The CE webpack fallback exhausted its 8 GiB worker heap. The first EE webpack run was stopped after the concurrent high-memory jobs filled RAM. The first typecheck attempts used the Node default heap and ran out of memory. The larger EE typecheck identified two actionable compiler errors that were corrected.
- The app server was already running when the assignment began. Seattle source reconciliation restarted it after initial stops. The source timer and Compose watch service were stopped, followed by the app service. Verification used the database, Redis, direct handlers, and offline build jobs. No live integration was changed or notified.

### Follow-up verification

- `NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck` passed. This was the clean rerun after fixing the header tuple type reported by the first full check.
- `NODE_OPTIONS=--max-old-space-size=14336 npm -w sebastian-ee run typecheck` passed. The earlier runs had exhausted their heap or identified two source errors that were corrected.
- The first 117-file related Vitest run passed 1,279 of 1,285 tests. The remaining six failures were an ARC-policy expectation that now requires receiver evidence before DNS work and an incomplete durable owner-reply fixture that omitted From. The four-file follow-up passed all 39 cases, including those six, the verified gateway attribution cases, and rejection of contradictory Microsoft principal claims.
- The 32-case PostgreSQL run passed again after the writer began retaining unrelated query parameters. The migration and rotation worked across two isolated tenants. No provider calls used live credentials.
- Seattle's external source service restarted the app after initial stops. A runtime-only systemd condition now holds source reconciliation while the app is stopped. Its sentinel is `%t/alga-draft-ingress-offline`.

### Clean test and package results

- From `server/`, `SKIP_DB_TESTS=1 VITEST_RECYCLE_FORKS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=2 src/test/unit/inboundWebhooks src/test/unit/email/inboundSenderEvidence src/test/unit/email/GmailAdapter src/test/unit/email/processInboundEmailInApp.threading.test.ts src/test/integration/microsoftWebhookUnifiedQueue ../shared/lib/email/__tests__ ../shared/services/email/__tests__ ../packages/integrations/src/webhooks/stripe` passed 1,285 tests across 117 files.
- The isolated PostgreSQL command above passed 33 tests in four files on the final run. It included the HMAC no-op without an exposure flag and the rejection of the previous HMAC after flagged rotation.
- With the two ARC header-line types made explicit, `NODE_OPTIONS=--max-old-space-size=8192 npm -w email-service run build` passed. The CE dependency graph had reported those two errors because the standalone email service checks with `noImplicitAny`.
- The provider fixtures cover ordered named Microsoft receiving assertions, conflicting principal claims, connector refusal, and the mailbox and SMTP-authenticated acceptance contract. Native Exchange and Graph need representative receiver samples before rollout. Citus execution remains unverified in Seattle.

## Reconciliation with main at `c1a95207cf`

The local merge `734d5ef82c` preserves the original draft commit `a47f2e679c`. The only merge conflict was in the inbound email additional-paths test fixture, where main added the comment query mock and the draft added live permission lookups. Main's write-origin wrapper and named-conversation handling are present in the merged processor.

| Verify-first feature | Evidence on main |
| --- | --- |
| F012 | `shared/services/email/processInboundEmailInApp.ts:1164` already consumed typed sender evidence. The generic-header provenance finding is inapplicable to that direct read on this revision. `shared/lib/email/listRewriteSender.ts:66–71` still consumed wire ARC and Authentication-Results. |
| F013 | `shared/services/email/processInboundEmailInApp.ts:1868–1884` still allowed thread-header contact and recipient matches without the same admission gate used by tokens. |
| F028 | `shared/services/email/providers/MicrosoftGraphAdapter.ts:1135` still collapsed provider headers with a last-value reduction. |
| F029 | `shared/services/email/unifiedInboundEmailQueueJobProcessor.ts:622,779` and `shared/services/email/inboundEmailCoreProcessor.ts:80–81` already loaded configured IMAP authserv IDs. The lack-of-configuration premise is inapplicable to those paths. The downstream bag and list-recovery use of wire authentication remained in scope. |
| F030 | `shared/services/email/providers/GmailAdapter.ts:761–770` already used the ordered list for typed evidence. The shared adapter's last-wins evidence premise is inapplicable. The sibling reducers at `server/src/services/email/providers/GmailAdapter.ts:645` and `packages/integrations/src/services/email/providers/GmailAdapter.ts:638` still needed consolidation. |
| F034 | `shared/services/email/processInboundEmailInApp.ts:1741–1743,1868–1884` derived internal status without a current ticket read/update check at the thread sender gate. The draft checks tenant permissions and co-managed record authority. |
| F038 | `ee/server/src/app/api/webhooks/ninjaone/route.ts:77,100` distinguished an unmapped lookup from a mapped request that required authentication. |

Commit `1bb44a914b` makes Graph receiver trust explicit per inbox, uses the same configured contract for the Graph adapter and both MIME ingestion lanes, and exercises the unconfigured and configured cases. Microsoft notifications without a usable message identifier now fail before transaction creation. The subscription lookup selects only the fields used for admission and verifies client state before entitlement checks and writes. The real REST list and detail routes now exercise the delivery mapper against PostgreSQL. New scrubbed records carry a database marker so their safe query parameters survive the read boundary and the backfill. Legacy query strings are removed when their historical authentication settings cannot be recovered.

### Resumed verification

- The isolated PostgreSQL rerun passed 33 cases in four files on application source commit `1bb44a914b`. The database was `ingress_security_resume`, using loopback PostgreSQL. Coverage includes the actual delivery REST path, tenant-scoped backfill and rotation, replay, native/co-managed reply admission, NinjaOne registration retry with a mock, and quote persistence.
- Real Citus 12.1 verification used a temporary loopback-only container and applied the migration using colocated, tenant-distributed tables created by the repository's webhook schema migrations. Both tenants had the same webhook and delivery UUIDs. The tenant-specific scrub preserved the other tenant, removed both credentials after the full backfill, set both rotation flags, and produced identical rows after a rerun. This is a single-node fixture matching the distribution model. It does not benchmark hosted migration duration.
- Six EE SCIM tests passed using `vitest run --config vitest.unit.config.ts src/__tests__/unit/scimAuthentication.test.ts`.
- The inherited EE artifact contained compile diagnostics and no `BUILD_ID`. The preserved build log ended with `Killed`. A CE rehearsal on the merged tree completed with a `BUILD_ID` using a private mount namespace that hid workspace secrets and a private network namespace. The final builds use the same isolation.
- The final related Vitest command below passed 1,312 tests across 119 files. It includes marketing public routes and direct Microsoft handler tests in addition to the inherited suites.

  ```sh
  cd server
  SKIP_DB_TESTS=1 VITEST_RECYCLE_FORKS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=2 \
    src/test/unit/inboundWebhooks src/test/unit/email/inboundSenderEvidence \
    src/test/unit/email/GmailAdapter src/test/unit/email/processInboundEmailInApp.threading.test.ts \
    src/test/unit/marketing src/test/integration/microsoftWebhookUnifiedQueue \
    ../shared/lib/email/__tests__ ../shared/services/email/__tests__ \
    ../packages/integrations/src/webhooks/stripe
  ```

### Seattle reconciliation

The application container was already stopped and stayed stopped during this run. The system Compose watch unit and the user `alga-workspace-source.timer` are inactive. The user service still has the runtime drop-in `/run/user/1001/systemd/user/alga-workspace-source.service.d/90-draft-ingress-offline.conf`. It checks for the absence of `/run/user/1001/alga-draft-ingress-offline`, which is still present.

When application startup is authorized, remove those two runtime files, run `systemctl --user daemon-reload`, and start `alga-workspace-source.timer`. Reconciliation can start the application container. Check the running source revision before collecting browser evidence.

### Review order

1. Trace the first receiving assertion from the provider through MIME staging to `processInboundEmailInApp`. Check the opt-in Graph receiver contract and compare the fixture claims with sanitized provider samples before enabling a native mailbox.
2. Check tenant read/update, active identity, and co-managed record authority on the two reply-match paths. Review the separate co-managed writer's admission before a comment or attachment is accepted.
3. Check the ingress guards and authentication ordering before subscription processing, tenant discovery, webhook dispatch, and delivery writes.
4. Review the migration's tenant predicate and rotation flag, then verify that a replay uses the stored body while history and audit rows contain no replacement credential.
5. Check the Stripe keyring limit, refresh and invalidation windows, and tenant plus platform readiness before setting the retirement switch.

### Workspace type and package checks

Application source commit `1bb44a914b` passed the workspace typechecks and standalone package build.

```sh
NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck
NODE_OPTIONS=--max-old-space-size=14336 npm -w sebastian-ee run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w email-service run build
```

### Application builds

- `npm run build:ce` passed on the final application source. Next compiled, generated all 79 static pages, and wrote a fresh `BUILD_ID`.
- `npm run build:ee` reached the 14 GiB V8 heap limit in the webpack worker and exited with SIGABRT before writing a `BUILD_ID`. This was a compiler resource failure. The EE workspace typecheck passed separately.
- `EDITION=ee USE_PREBUILT=true npm -w server run build:enterprise:turbo` passed on the same source. Next compiled, generated all 79 static pages, wrote a fresh `BUILD_ID`, finished writing its cache, and exited zero.
- Build processes used two page-generation workers and ran serially. Private network and mount namespaces disconnected the build from the workspace stack and replaced its secrets mount with an empty directory for the build process.

### Delivery credential review follow-up

The scrubber now uses the default and configured HMAC header names. A hexadecimal header value alone does not establish that it is a signature. Delivery ingestion, history reads, and the migration preserve hexadecimal idempotency and correlation values. The tests verify duplicate suppression through the real request processor and PostgreSQL storage for bearer and HMAC webhooks. A copied idempotency value is removed when the stored header identifies it as a signature.

Settings updates and rotations serialize on the tenant-scoped webhook row. An edit uses the current credential reference from the database. A same-credential edit preserves the pending remediation flag, including when it explicitly resubmits the same value. Tests cover path-token and HMAC edits before remediation, stale settings submitted after rotation, and both the old and replacement credentials.

The inbound-webhook unit suite passed 236 tests in 39 files. The final PostgreSQL credential suite passed eight tests. The Citus 12.1 backfill preserved unrelated hexadecimal keys, scrubbed known credentials, and passed tenant-isolation and idempotence checks. The application remained stopped for all checks.

### Historical signature review follow-up

Delivery writes now store the signature-header names used at capture, without storing the header values. The backfill and read mapper use that policy when it exists. The follow-up migration revisits rows marked by the earlier Boolean-only scrub and records completion independently of that flag. Rows without a capture-time policy use conservative redaction. Ambiguous diagnostic values get stable fingerprints, and duplicate detection checks the original idempotency value and its fingerprint. Exact hexadecimal values remain available when the capture-time policy establishes their purpose. Replay receives the sanitized headers and stored body.

The final inbound-webhook unit run passed 236 tests in 39 files. Eleven PostgreSQL tests passed, covering renamed or unavailable configurations, read-only history, replay, correlated idempotency, and repeat backfills. The Citus 12.1 check passed with a previously marked delivery whose webhook configuration was unavailable. CE and EE typechecks passed. The application remained stopped.

### Ingress repair on the published branch

The shared Stripe route now refreshes from the same live endpoint check as retirement readiness. An enabled endpoint on the tenant-qualified URL consumes no legacy signing-key slot. The PostgreSQL fixture seeded 135 enabled tenants, retained two legacy keys, and dispatched both a legacy-tenant delivery and a platform-signed delivery to the expected tenants. At the 128-key limit, an invalid signature attempted at most 129 checks including the platform key. Verification used no database or secret discovery. The fixture also covers migration and key changes, duplicate-key refusal, a full legacy set, unavailable discovery, and 410 retirement.

The NinjaOne fixture executes both real lookup functions and the route against transaction-scoped PostgreSQL rows. It checks the runtime representation of the JSONB value before exercising custom-header and raw-body HMAC authentication. Both URL forms accept valid deliveries, update the fixture device, and publish both events. Refused deliveries leave the fixture device, alerts and tickets untouched and publish no events. The existing remediation case covers staged-secret reuse and mocked re-registration. No NinjaOne production code needed adjustment.

The Exchange cases use synthetic Graph responses, tenant ticket permissions, real thread matching, and the real comment writer or quarantine path. They confirm internal attribution for the two modeled mechanisms, and quarantine for a connector and an inbox without receiver opt-in. Native samples and the live proxy walkthrough still require review. The [Exchange and trusted ingress procedure](INGRESS-REVIEW-WALKTHROUGH.md) gives the sample requirements, trusted proxy topology and expected outcomes. The existing guide and artifacts were left in place.

### Repair verification

- The related offline Vitest command from the resumed verification section passed 1,312 tests across 119 files. This includes Stripe signature verification, dispatch, retirement, NinjaOne ingress, sender-authentication provenance and admission, public ingress, credential handling, and the Microsoft webhook.
- From `server/`, `TEST_DB_NAME=ingress_security_repair VITEST_RECYCLE_FORKS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 src/test/integration/inboundWebhooks/{emailReplyAdmission,credentialProtection,ninjaOneWebhookRemediation,legacyStripePopulation}.db.test.ts src/test/integration/quoteLinkDecision.integration.test.ts` passed 68 tests across five files with loopback PostgreSQL and local database credential paths.
- From `ee/server/`, `vitest run --config vitest.unit.config.ts src/__tests__/unit/scimAuthentication.test.ts` passed six tests. `npm -w @alga-psa/billing test -- tests/quote/quotePdfGenerationService.test.ts tests/quote/quoteAcceptanceBlock.test.ts tests/quote/quoteAcceptanceFinalization.test.ts` passed 32 tests.
- `NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck`, `NODE_OPTIONS=--max-old-space-size=14336 npm -w sebastian-ee run typecheck`, and `NODE_OPTIONS=--max-old-space-size=8192 npm -w temporal-workflows run type-check` passed. `npm -w temporal-workflows run build` passed the TypeScript, alias, email, migration, and Salesbuildr checks with network and secrets isolated.
- The first CE build stopped in the prerequisite `email-service:build` task with two TS7031 errors on unchanged ARC header-line destructuring inherited from `f76f47491d`. Explicit parameter types resolved the standalone compiler errors. The retry built the CE dependency graph successfully, including the email service.
- The offline Nginx walkthrough passed with clients bound to `127.0.0.2` and `127.0.0.3` in a private network namespace. The loopback echo listener saw the respective peer as the sole forwarded address and received none of the supplied alternate forwarding headers. The test upstream was an echo listener.
- The CE retry completed `npm run build:ce`, generated all 79 static pages, and wrote a fresh `BUILD_ID`. The offline build used a private network namespace, a temporary empty secrets mount, two static-generation workers, and a separate Next output directory.
- The inherited app was running at arrival and was stopped. Seattle managed reconciliation later started it independently, including once while its timer was inactive. The app was stopped again and the runtime source-service condition and sentinel described above were restored. The verification commands used isolated builds, PostgreSQL, fixtures, and direct handlers.
- The first EE application build used the established Turbopack target and reached the VM's kernel OOM limit during compilation. It exited 137 without an EE `BUILD_ID`. The retry ran `EDITION=ee USE_PREBUILT=true npm -w server run build:enterprise:turbo` in the same offline namespace setup as CE, with `NEXT_BUILD_CPUS=2 TURBO_TASKS_AVAILABLE_PARALLELISM=4 RAYON_NUM_THREADS=4 NODE_OPTIONS=--max-old-space-size=8192` and a temporary 8 GiB swap file.
- The EE retry exited zero, generated all 79 static pages, wrote a fresh `BUILD_ID` and finished writing its filesystem cache. The build output was moved out of the checkout and temporary swap was removed.
