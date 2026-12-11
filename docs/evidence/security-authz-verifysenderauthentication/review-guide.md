# PR #4149 sender authentication repair

## Draft Implementation rerun (2026-12-11)

No plan is attached to this work item. The starting tree was clean except for preserved, pre-existing untracked artifacts. The starting local, origin, and PR #4149 heads all matched `1ed283f37417f7b98fa97e5f24b03a41845fda25`.

### Newly executed evidence

- Repaired the native internal sender-confirmation gate for replies matched by `In-Reply-To` or `References` when no embedded native reply token is present. The persisted confirmation binds the tenant, actor and registered mailbox, ticket, matched thread parent when present, provider message identity, original mapped message digest, and canonical content digest. Redemption uses the existing authenticated actor and admission checks, native comment writer, delivery lease, and advisory-lock concurrency boundary. A header-only confirmation does not invent an email reply token or alter the schema.
- `cd server && DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t "confirms a native internal header-threaded reply" --reporter=dot` — **1 passed**. Production MIME mapping supplies both threading headers and no embedded token. Forged `Authentication-Results`, `AuthSource`, and `AuthAs` remain untrusted. The test verifies zero comments before approval, wrong-user denial, intended-user approval, one internal comment with canonical bold/link content, ticket reopening, duplicate-ingestion dedupe, replay denial, and overlapping approval serialization.
- Regression sensitivity: with the former token-only gate temporarily restored, that same behavioral test failed at ingestion with `unauthorized_thread_header_sender` instead of `native_sender_confirmation_requested`; the repair was restored and the passing run recorded above.
- The original production-Gmail native-token regression remains separate and passed independently: `confirms a native internal reply through the production Gmail adapter, reopens its ticket, and denies replay` — **1 passed, 22 skipped**. It exercises the production Gmail adapter with an embedded native reply token, intended-user approval, concurrency, replay denial, and ticket reopening.
- The two native internal cases pass in source order with `DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t 'confirms a native internal' --sequence.shuffle=false --reporter=dot` — **2 passed, 21 skipped**. They also pass in reverse order with `--sequence.shuffle=true --sequence.seed=2 --reporter=verbose`; verbose output confirms the header-threaded case runs before the Gmail-token case. Their actor emails and reply, recovery, and parallel message/content identities are disjoint.
- The original ordinary-PSA requester-contact recovery case remains separate and passed independently: `recovers unsigned Microsoft contact replies for a PSA tenant without co-managed participation` — **1 passed, 22 skipped**. This preserves the contact-specific recovery case without co-managed participation; the new scheduler integration verifies automatic delivery independently.
- `cd server && DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t "schedules failed and pending forged-header internal Microsoft confirmations for an ordinary PSA tenant" --reporter=dot` — **1 passed**. Through the registered production fan-out handler and a real pg-boss worker, a failed send becomes retryable and succeeds on the next scheduled tick; separately, an intent created while the workflow email provider is unregistered remains `pending` with zero attempts and becomes `sent` after the provider is registered and the later scheduled tick fires. Both intended users approve and each persists exactly one internal comment; duplicate ingestion and token replay do not add comments. The ordinary PSA tenant has no co-managed participation. The durable CE cadence is five minutes; only the installed test schedule is shortened to one minute. This took about 80 seconds including runner setup and the scheduled tick wait.
- After isolating the fixture collision, the complete confirmation integration file passed with `DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts --sequence.shuffle=false --reporter=dot` — **23 passed** in 94.47 seconds. The earlier suite-context Gmail-token timeout is resolved by the independent fixture identities and bounded, cleanup-safe write gates.
- Additional current-run suites: `inboundEmailInApp.webhooks.integration.test.ts` — **47 passed**; CE schedule convergence and maintenance fan-out unit suites — **36 passed**; EE Temporal schedule-upsert suite — **3 passed** (schedule-operation stand-ins; no live Temporal cluster).
- Current-run checks: co-managed typecheck, shared and server TypeScript checks with 14 GB heap, `npm run build:shared`, and official `NODE_OPTIONS=--max-old-space-size=14336 npm run build:ce` all **passed**. The CE build compiled the Next.js app and generated all 75 static pages; it emitted existing Turbopack warnings. No app server was started.

### Repeatable review walkthrough

Run from the repository root. These are behavioral tests against generated MIME and the local integration database; they do not require starting the app server. Allow roughly 10 seconds for the header-only case and up to 2 minutes for pg-boss startup plus the next scheduled cron tick.

1. **Native header-threaded internal reply without a token**

   ```sh
   cd server
   DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t "confirms a native internal header-threaded reply" --reporter=dot
   ```

   The fixture creates an outbound ticket notification with an RFC Message-ID, then maps an internal multipart reply containing matching `In-Reply-To` and `References`, forged provider/authentication claims, and no `[ALGA-REPLY-TOKEN ...]`. Observe `native_sender_confirmation_requested` and zero comments before approval; the forged headers do not authorize or bypass confirmation. A different user is refused. The registered intended user approves, and the resulting comment has internal `user_id`, canonical bold/link BlockNote content, and the configured reopened status. Duplicate ingestion, replay, and overlapping approval leave one comment. Teardown restores the prior ticket and board settings and deletes the temporary status, provider, and defaults; integration-suite teardown cleans its seeded rows.

   The retained production-Gmail token regression is a separate case:

   ```sh
   cd server
   DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t "confirms a native internal reply through the production Gmail adapter" --reporter=dot
   ```

   Expected: the production adapter fetches the token-bearing message, confirmation goes to Alice, a different actor cannot approve, and Alice's approval persists exactly one comment.

2. **Ordinary PSA tenant and initial confirmation delivery**

   The following scheduled case includes initial delivery and a second pending-to-sent scenario. It creates an ordinary PSA tenant with an internal ticket-updating user and no co-managed participation. The transport stand-in returns a temporary failure on the first send; inspect that `sender_confirmation` row in `failed` state and verify the comment count remains zero. The test then unregisters the workflow mail provider, ingests another confirmation, and verifies it stays `pending` with zero attempts. Re-registering the provider does not itself invoke delivery; only the subsequent scheduled dispatch sends that pending confirmation.

3. **Automatic failed-send retry and pending-to-sent delivery through the CE scheduler**

   ```sh
   cd server
   DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t "schedules failed and pending forged-header internal Microsoft confirmations for an ordinary PSA tenant" --reporter=dot
   ```

   The test registers the production fan-out handler on pg-boss and schedules `maintenance-fanout:inbound-sender-confirmation-recovery`. Its persisted production cadence is `*/5 * * * *`; the test re-upserts that one schedule at `* * * * *` so an actual cron tick arrives within 75 seconds. Do not invoke recovery directly. Observe the failed initial send transition to `sent` at `attempts: 2` and the no-provider intent transition from `pending`, `attempts: 0` to `sent`, `attempts: 1`. Both recipients must be the registered actor mailbox. Teardown unschedules the cron, stops the runner, resets the workflow mail registry and environment, and removes the created ordinary PSA tenant through suite cleanup.

   The retained ordinary-PSA requester-contact recovery case remains separate:

   ```sh
   cd server
   DB_POOL_MAX=2 npx vitest run --config vitest.config.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts -t "recovers unsigned Microsoft contact replies for a PSA tenant without co-managed participation" --reporter=dot
   ```

   That direct recovery case is not evidence of automatic scheduling; use the scheduler case above for that claim.

4. **Intended-user approval, attribution, replay, and reopening**

   The native header-threaded case above covers intended-user approval, internal actor attribution, reopening, and replay. The scheduled PSA case covers approval of the recovered confirmation and exactly-once persistence for an ordinary tenant. Expected final state is one comment; re-ingesting the same provider message returns `deduped` and leaves that count at one.

### Newly executed evidence, historical evidence, and later live review

The newly executed evidence above is limited to the named current-run integration and scheduler tests. Existing screenshots and recordings are historical and are not claimed as evidence for this revision. No fresh browser walkthrough, live Gmail/Microsoft/IMAP delivery, live DNS check, or deployed EE/Temporal scheduler execution was performed. The app server was not started or restarted. A later reviewer should first inspect the token-free header confirmation payload and pg-boss cron integration test, then execute the commands above and perform separate live provider/browser review. Do not treat the direct requester-contact recovery case or EE Temporal schedule-operation unit test as proof of automatic production delivery.

## Latest repair: mailing-list headers are candidates only

Review `shared/lib/email/listRewriteSender.ts` and the queue processor first. `Authentication-Results` and `ARC-Authentication-Results` are sender-controlled MIME fields and are no longer consulted when recovering a list-rewritten sender. The recovered address is retained only as a candidate; it cannot grant contact attribution. In `processInboundEmailInApp`, contact attribution requires independently verified aligned DKIM evidence, otherwise a matching active registered contact must confirm through the native one-time mailbox flow. The confirmation is bound to tenant, actor, reply token, provider message identity, and canonical content, and native admission is repeated before persistence.

New Microsoft and IMAP ingestion-to-persistence regressions reproduce forged `From`, `X-BeenThere`, `X-Original-From`, `X-Original-Sender`, Authentication-Results, and ARC success claims. Both remain quarantined with zero comments until the registered contact confirms; confirmation then writes exactly one correctly attributed comment and replay writes no duplicate. Positive list/forwarded confirmation and forged-list cases use production MIME mapping plus the local DB and native comment path. They do not establish live provider interoperability.

Review this guide against the commit SHA linked from the PR after publication. This guide contains repository-local checks for the repaired HEAD; earlier screenshots and smoke recordings are historical and are not evidence for this revision. The original receiver-header authorization and fail-closed-on-all-Microsoft/IMAP policy are superseded: matched active internal candidates use authenticated registered-mailbox confirmation, and unsigned requester contacts use the distinct native contact confirmation flow.

## Takeover repair: scheduled recovery

Review the native maintenance registration and the CE/EE schedule catalogs first. The previous revision defined the recovery handler after CE schedule convergence and only inside the server process. CE therefore never installed its cron, and the separate EE Temporal scheduler never saw its schedule registration. Directly calling recovery in a test did not establish automatic delivery.

`inbound-sender-confirmation-recovery` now runs every five minutes through the existing native maintenance catalog. CE installs its pg-boss schedule during convergence. The EE worker creates its Temporal schedule from the shared catalog and forwards execution to the registered server handler. Neither scheduling nor tenant selection requires co-managed participation. The selector limits work to active tenants holding pending, failed, or interrupted confirmation deliveries.

The CE converger and EE `setupSchedules` behavioral regressions both failed before this repair. They now assert the actual scheduler calls, including repeat setup. A real-database case creates a separate PSA tenant without co-managed participation, maps unsigned Microsoft MIME through the production mapper, observes a failed confirmation send, runs the registered maintenance fan-out, confirms mailbox possession, and verifies one comment attributed to that contact. Forged organization/authentication headers remain untrusted. The contact concurrency case pauses the first worker after message dedupe but before persistence, advances beyond its lease, starts a replacement, and verifies they still persist one comment.

Current verification:

- Server: **15 files, 240 tests passed**. This is the 12-file focused command below plus `src/test/integration/inboundEmailInApp.webhooks.integration.test.ts`, `src/test/unit/jobs/ceMaintenanceSchedules.unit.test.ts`, and `src/test/unit/maintenanceJobFanout.unit.test.ts`.
- EE scheduler: `cd ee/temporal-workflows && npx vitest run --config vitest.no-docker.config.ts src/schedules/__tests__/setupSchedules.contract-cadence-replenishment.test.ts` — **3 tests passed**. Temporal schedule operations are stand-ins; this does not create a live Temporal schedule.
- Shared and co-managed typechecks, types and shared builds, and email-service build passed.
- Full server TypeScript check again exhausted its 8 GB V8 heap without a source diagnostic. The production build (`NODE_OPTIONS=--max-old-space-size=8192 NEXT_DIST_DIR=.next-review NEXT_BUILD_CPUS=1 NX_DAEMON=false npx nx build server --skip-nx-cache`) also exhausted its 8 GB heap and exited with SIGABRT after about seven minutes; no source diagnostic was emitted. Neither full-project check passed.

The app server was not started. These checks establish scheduler registration and handler behavior through stand-ins and the local database. Live provider, DNS, browser, and deployed scheduler operation remain unverified. Human Review Approval is still required.

## Earlier repair: native contact confirmation recovery and redemption

The unsigned Microsoft requester-contact path no longer depends on the optional `coManagedInboundCommentSeam`; native ingestion queues the contact confirmation directly when that seam is absent. Its five-minute delivery-recovery job is registered independently of the co-managed capability and scans only tenants with pending/failed/sending sender-confirmation intents. Contact lookup excludes inactive contacts; the registered contact is checked again before sending and during redemption, and `TicketModel.createComment` rejects an inactive contact at persistence.

Contact redemption holds a PostgreSQL transaction advisory lock for the confirmation source across claim, native admission, and comment persistence. Concurrent/stale retries serialize and re-run normal message dedupe; if a process stops after the comment transaction commits but before confirmation finalization, the retry resolves the existing comment instead of inserting another. The lock prevents a slow original redemption and stale replacement from persisting concurrently.

Additional behavioral cases in `server/src/test/integration/emailServiceCoManagedInbound.integration.test.ts` cover Microsoft MIME ingestion with the comment seam absent for a PSA tenant, a persisted comment followed by simulated process interruption and successful deduped retry, overlapping confirmations, and contact deactivation between request and approval with no comment or watch-list mutation. `server/src/app/api/co-managed/inbound-confirmation/route.test.ts` exercises anonymous contact confirmation page/POST behavior and same-origin rejection. These tests use the local DB and provider stand-ins; they are not live Microsoft interoperability or browser tests.

Latest focused rerun after this repair: `cd server && npx vitest run src/test/integration/emailServiceCoManagedInbound.integration.test.ts src/app/api/co-managed/inbound-confirmation/route.test.ts` — **2 files, 17 tests passed**. `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p shared/tsconfig.json`, co-managed package typecheck, and `npm run build:shared` passed. The full server typecheck exhausted the 8 GB V8 heap after about 253 seconds without a TypeScript diagnostic. `NX_DAEMON=false npx nx build server --skip-nx-cache` reached the Next.js production build worker, which exhausted the 8 GB V8 heap after about six minutes; no source diagnostic was emitted. The app server was not started.

## Read first

1. Review [the native requester contact gate](../../../shared/services/email/processInboundEmailInApp.ts) and [contact confirmation redemption](../../../packages/co-managed/src/inboundSenderConfirmation.ts) first. A valid reply token alone cannot authorize an arbitrary From; unsigned contact replies wait for a one-time link to the matched ticket contact's registered email, then re-run native admission and persist with contact attribution.
2. Legitimate Microsoft internal replies use an expiring authenticated confirmation to the matched active user's registered mailbox. A Graph emulator-backed ingestion test fetches forged `Sender`/`From` and success-claim headers, runs MIME mapping and real DB admission, confirms that no comment exists before approval, then verifies Alice authored exactly one persisted comment.
3. Gmail, Microsoft, and IMAP co-managed internal replies use the same confirmation path. Approval is bound to tenant, intended actor, reply token, provider/message identity, exact content digest, and 15-minute expiry; it re-runs tenant, relationship, audience, grant, and permission admission. Concurrent redemption is atomically claimed. A claim interrupted before or after the idempotent comment write becomes retryable after a 60-second lease, while an active claim remains protected.
4. Forged MIME `From`, `Sender`, `Authentication-Results`, `AuthSource`, or `AuthAs` never grants internal identity. Independently verified aligned DKIM is evidence for the signing domain and signed content only; it does not establish an exact mailbox.
5. An unsigned Microsoft requester reply matching an active ticket contact is held without a comment and confirmed through a one-time link sent to that contact's registered email. Redemption re-runs normal native admission and persists as the contact. This works for PSA tenants without co-managed participation, and delivery recovery is registered independently of that capability. Contact inactivity is rechecked before send and redemption and at comment persistence. Delivery failures are retryable; stale `sending` claims recover after 60 seconds with attempt fencing. A provider-accepted send can produce a duplicate email if finalization was interrupted, while comment persistence remains idempotent.

## Evidence matrix

| Mode | Evidence used for actor | Result when evidence is insufficient |
|---|---|---|
| Gmail | OAuth-fetched Gmail message; ordered duplicate Authentication-Results retained for diagnostics; original RFC 822 bytes independently checked for DKIM. Gmail API exposes headers without provenance, so `mx.google.com` and first-header position alone are not trusted. | Matched active internal user receives an owner confirmation; unmatched candidate is quarantined. Aligned verified DKIM can support contact attribution only. |
| Microsoft | Graph `sender` derives from incoming `Sender`, falling back to `From`; Graph OAuth authenticates access to the receiving mailbox only. Neither is author proof. | Matched active internal candidate receives authenticated confirmation; no candidate, expiry, mismatch, or revoked authorization means no comment. |
| Microsoft unsigned requester contact | Message claims only; contact candidate is selected from the ticket's tenant/client and registered contact address. | Confirmation link goes only to that registered address. Until POST redemption, no attributed comment exists; altered content, wrong contact, expired/replayed token, and unmatched contacts cannot write. |
| Generic IMAP | Authenticated account identifies the fetched mailbox, not the author. Receiver assertions are not trusted without a configured, verified strip/prepend boundary. Original MIME is independently checked for DKIM. | Matched active internal user receives owner confirmation; unmatched candidate is quarantined. Aligned verified DKIM can support contact attribution only. |
| Intra-organization | Provider fetch plus message claims; no independent author mailbox signal. Organization-looking headers are not trusted. | Confirmation or refusal. |
| Unsigned | From/Sender claims only; no DKIM proof or independent mailbox signal. | Owner confirmation or refusal. |
| Forwarded | Original signature can be independently checked if preserved; forwarding changes may break it. Forwarded `From`, auth headers, and ARC do not grant identity here. | Owner confirmation for a matched active user; otherwise refusal. |

No raw Authentication-Results, AuthSource, or AuthAs header is used as evidence, even when its authserv-id appears provider-like. Gmail duplicate fields remain ordered and visible for diagnostics, but Gmail API does not provide provenance that lets this worker distinguish a receiver assertion from a copied header. The production MIME verifier checks DKIM over original bytes against DNS; an aligned signature can support contact attribution only, never an internal actor. Microsoft Graph sender is message-derived per [Microsoft's MIME conversion specification](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcmail/07da79f6-8d3f-4021-b9fc-ee89af0fabad); receiving-mailbox OAuth does not attest to the message author. No current provider path establishes an independent author mailbox identity. This supersedes all earlier guide and fact statements that Graph sender was authenticated mailbox proof.

## Repository verification

Focused behavioral run (real DB admission/comment path; mocks around email-service boot and outbound confirmation transport):

```sh
cd server
npx vitest run --config vitest.config.ts \
  ../shared/lib/email/__tests__/senderAuthVerification.test.ts \
  ../shared/services/email/__tests__/senderAuthenticationIngestion.test.ts \
  ../shared/services/email/__tests__/processInboundEmailInApp.coManagedTokens.test.ts \
  ../shared/services/email/__tests__/processInboundEmailInApp.test.ts \
  ../shared/services/email/__tests__/processInboundEmailInApp.additionalPaths.test.ts \
  ../shared/services/email/__tests__/processInboundEmailInApp.autoCreateContact.test.ts \
  ../shared/services/email/__tests__/processInboundEmailInApp.inboundRules.test.ts \
  src/test/integration/emailServiceCoManagedInbound.integration.test.ts \
  src/test/unit/email/GmailAdapter.listMessagesSince.test.ts \
  src/app/api/co-managed/inbound-confirmation/route.test.ts \
  src/test/unit/middleware.apiKeyAuth.test.ts \
  src/test/unit/T010.serviceSessionGates.test.ts
```

Result on the repair worktree: **12 files, 155 tests passed**. It covers Graph emulator ingestion and confirmation to one comment, Gmail adapter and IMAP MIME ingestion followed by confirmation then one comment, unsigned and forwarded IMAP confirmation, forged Gmail-looking headers, Microsoft-looking `AuthSource`/`AuthAs` and duplicate auth-result headers, wrong approver, unrelated tenant, refusal with zero comment writes, contact attribution, failed confirmation delivery followed by recovery, and concurrent stale-send recovery. DKIM tests use generated signatures and an injected DNS-key resolver, including body tampering, From mismatch, invalid signature, DNS lookup failure, fully covered signatures, and `l=` signatures with attacker-appended unsigned body bytes. Only fully covered aligned signatures support contact attribution.

Broader webhook regression: `cd server && npx vitest run --config vitest.config.ts src/test/integration/inboundEmailInApp.webhooks.integration.test.ts --reporter=dot` — **1 file, 47 tests passed**. Positive contact fixtures pass typed evidence from independent original-byte DKIM verification; raw DMARC claims cannot establish an internal author or reopen a ticket. Previously unauthenticated unmatched reply-token fixtures now quarantine before comment/watch-list writes; valid contact fixtures continue to test threading, attachments, and idempotency. This suite is separate from the co-managed confirmation scenarios above.

Follow-up for this review revision: the replaced Graph-trust fixture is now a provider-to-persistence emulator scenario. It seeds a message with forged `Sender`/`From`, provider-looking `AuthSource`/`AuthAs`, duplicate success-claim headers, and a forged RFC `Message-ID` in the Graph emulator, fetches its RFC 822 source through the production `MicrosoftGraphAdapter`, maps the MIME with the production ingestion mapper, and passes that result to real DB co-managed admission and comment persistence. It asserts zero comments before authenticated confirmation and exactly one comment by Alice after confirmation. The same DB admission test drives Gmail through `GmailAdapter.getMessageDetails` with a stubbed Gmail API and IMAP through the production RFC 822 MIME mapper; these exercise provider mapping plus real admission, not a live Gmail service or IMAP server. The separate Graph emulator smoke suite exercises actual Graph HTTP fetch and MIME conversion.

Confirmation edge coverage: expiry and payload/content tampering are refused; revoked work grants are rechecked at redemption; concurrent redemption returns one successful result and creates one comment. Recovery integration cases expire a claim before writing and after a persisted idempotent write, then verify retry completes with exactly one comment; a fresh active claim remains non-redeemable. Route tests check authenticated intended-user session and same-origin POST, preserve the original confirmation callback through the `/auth/msp/signin` destination, and make the callback usable for approval. Route persistence is mocked; the approval service and both recovery windows use the real-database integration test. Middleware behavior tests send requests through the actual middleware: the exact confirmation path reaches the route, while an unrelated API remains 401-protected. Provider assertions remain ordered diagnostics; legacy serialized boolean trust flags are accepted during queue transition but ignored by admission.

Confirmation API route: **1 file, 3 tests passed**. Co-managed package suite: **19 files, 210 tests passed**. Graph emulator suite: **11 files, 116 tests passed**. These runs cover the route's intended-user/same-origin checks, callback return path, stale versus active confirmation rendering, admission and writer behavior, and the emulator's Graph message flow.

Additional local checks:

- `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p shared/tsconfig.json` — passed after final evidence-type changes.
- `npm run typecheck --workspace=@alga-psa/co-managed` — passed.
- `npm run test --workspace=@alga-psa/co-managed` — 19 files, 210 tests passed, including the confirmation-required admission outcomes.
- `npm run build:shared` — passed.
- `NX_DAEMON=false npx nx build email-service --skip-nx-cache` — passed.
- Final-revision `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p server/tsconfig.json` — not completed; the full server TypeScript project exhausted the 8 GB V8 heap after about 90 seconds without a TypeScript diagnostic.
- Final-revision `NODE_OPTIONS=--max-old-space-size=8192 NX_DAEMON=false npx nx build server --skip-nx-cache` — not completed; the Next.js production build worker exhausted its 8 GB V8 heap after about 10 minutes. No source diagnostic was produced.
- `NODE_OPTIONS=--max-old-space-size=8192 npx nx build server --skip-nx-cache` — did not complete: Next.js production build worker exhausted the 8 GB V8 heap. No source diagnostic was produced. The app server was not started.
- `npm run build --workspace=@alga-psa/emulator-msgraph` — passed. `npm run test --workspace=@alga-psa/emulator-msgraph` — 11 files, 116 tests passed. This exercises the repository Graph emulator itself; the provider-to-persistence test separately exercises the repaired adapter against that emulator.

## Fidelity and remaining checks

The focused admission integration uses a real local test database and real co-managed admission/comment writer. Graph source fetch uses the in-process wire emulator, not a live tenant. Gmail adapter API responses and outbound confirmation delivery are test stand-ins; IMAP exercises production raw MIME mapping but does not connect to GreenMail. The Microsoft emulator's generated Graph sender follows the modeled incoming `Sender` with fallback to `From`; it does not reproduce all Exchange transport normalization. DKIM verification uses maintained `mailauth`; cryptographic verification tests use generated signatures and injected DNS keys (or DNS failure), while runtime verification uses system DNS. No live DNS/provider interoperability test was run here.

Compatibility tradeoff: co-managed internal replies from all three integrations require an authenticated mailbox confirmation before a comment is written, so delivery is delayed. Unsigned or forwarded messages without usable aligned DKIM cannot receive automatic contact-domain attribution; when no authenticated confirmation candidate is available they remain quarantined. This preserves a usable confirmation path while rejecting automatic attribution that the provider evidence cannot establish.

The prior statement above that unsigned messages without aligned DKIM have no contact confirmation option is superseded for requester contacts: Microsoft replies that match the active ticket contact can be confirmed at that contact's registered email. This is a manual mailbox-possession step and may delay comments; arbitrary From addresses do not receive a confirmation or create a comment even if they possess a reply token. Confirmation delivery result failures stay retryable. Stale send claims are retried after 60 seconds; if the provider accepted mail before interruption, the same expiring link may be delivered twice.

Boundary fixes on this repair revision: the exact confirmation API route is exempt from middleware's API-key presence check, while handler actor/session and same-origin checks remain active. The anonymous sign-in link targets `/auth/msp/signin` and carries the original callback. DKIM `l=` signatures that leave body bytes unsigned are rejected for contact attribution even when cryptographic verification and domain alignment pass. Both service and confirmation-page loader allow stale redemption retry only after the shared 60-second claim lease.

The app server and browser/manual review were intentionally not started for this repair. Reviewers should inspect the contact route's mailbox-link/same-origin POST boundary, the active ticket-contact re-resolution, and the existing authenticated internal-user callback path, then validate both experiences in a later live review step. No prior screenshots should be attributed to this HEAD.

## Publication record

- Exact PR head SHA and publication time are recorded in the PR description alongside this guide after publication.
- PR: https://github.com/Nine-Minds/alga-psa/pull/4149
- External CI: `gh pr checks 4149` reported no checks for the pushed repair when queried. Recheck the PR for later runs; no external CI was awaited as part of this assignment.

## Draft Implementation verification (2026-11-05)

Re-run on starting HEAD `7407cc73154f617a452f0269cf4ee73cb4eb6487`:

- Server behavioral command above, with `src/test/integration/inboundEmailInApp.webhooks.integration.test.ts`, `src/test/unit/jobs/ceMaintenanceSchedules.unit.test.ts`, and `src/test/unit/maintenanceJobFanout.unit.test.ts` included: **15 files, 240 tests passed**. The local DB integration confirms IMAP internal confirmation and unsigned Microsoft contact confirmation for a non-co-managed PSA tenant each persist exactly one authorized comment. The Graph message fetch uses the in-process Microsoft Graph emulator; Gmail API responses and outbound confirmation transport are test stand-ins; IMAP uses production MIME mapping rather than a live IMAP server. DKIM fixtures are generated and DNS keys are injected; no live DNS or provider interoperability was exercised.
- `cd ee/temporal-workflows && npx vitest run --config vitest.no-docker.config.ts src/schedules/__tests__/setupSchedules.contract-cadence-replenishment.test.ts`: **3 tests passed**, including actual schedule-upsert calls to a Temporal stand-in.
- `npm run test --workspace=@alga-psa/co-managed`: **19 files, 210 tests passed**.
- `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p shared/tsconfig.json`, `npm run typecheck --workspace=@alga-psa/co-managed`, `npm run build:shared`, and `NX_DAEMON=false npx nx build email-service --skip-nx-cache`: passed.
- Full server TypeScript check was retried with `NODE_OPTIONS=--max-old-space-size=10240 npx tsc --noEmit -p server/tsconfig.json` to address the previous 8 GB V8 heap exhaustion. It again exhausted the V8 heap after about 3 minutes (10 GB heap, approximately 10.6 GB RSS) without a source diagnostic. The server production build was not run in this pass: the shared host had exhausted swap and only about 2.4 GB available RAM after the typecheck, so starting another memory-intensive worker was not viable. The prior 8 GB production build attempt on this repair branch also exhausted its heap, as recorded above. Neither server check is a pass.

The app server was not started or auto-healed. These are local tests/builds, not live UI, DNS, Gmail, Microsoft tenant, IMAP server, or deployed scheduler evidence. Reviewer priority: inspect the confirmation requirements and the evidence boundary for unsigned, forwarded and intra-organization messages, then the CE/EE scheduler registration and recovery fencing. Exact published SHA is recorded after this evidence refresh is committed.

## Draft Implementation rerun

### Mailing-list authorization repair (2026-11-05)

At the prior review revision, the MIME mapper converted raw Authentication-Results/ARC claims into `x-resolved-original-sender`, and contact attribution trusted that synthetic field even when original-byte DKIM failed. This was a concrete forged-header authorization bypass. The current repair deletes that trust bridge: list values nominate candidates only, and unverified candidates use existing registered-contact confirmation.

- `cd server && npx vitest run --config vitest.config.ts ../shared/lib/email/__tests__/listRewriteSender.test.ts ../shared/services/email/__tests__/senderAuthenticationIngestion.test.ts ../shared/services/email/__tests__/processInboundEmailInApp.test.ts src/test/integration/emailServiceCoManagedInbound.integration.test.ts src/test/unit/unifiedInboundEmailQueueJobProcessor.fetch.test.ts src/test/unit/email/GmailAdapter.listMessagesSince.test.ts ../shared/services/email/providers/__tests__/MicrosoftGraphAdapter.diagnostics.test.ts` — **7 files, 101 tests passed**, including Microsoft and IMAP forged-list rejection before confirmation, exactly one correctly attributed comment after confirmation, and replay dedupe.
- `NODE_OPTIONS=--max-old-space-size=14336 npx tsc --noEmit -p tsconfig.json` from `server/` — passed with the complete project and no diagnostic.
- `NEXT_BUILD_CPUS=1 NEXT_BUILD_MAX_OLD_SPACE_SIZE=14336 NEXT_DIST_DIR=.next-list-repair ./scripts/build-production-server.sh community` ran the complete community Next.js production build: webpack compilation, all 75 static pages and production trace collection passed; `.next-list-repair/BUILD_ID` exists. The wrapper returned 1 only at its final artifact assertion because it hardcodes `server/.next/BUILD_ID` while this run deliberately set the isolated `NEXT_DIST_DIR`; the `next build --webpack` phase itself returned success. Existing 8 GB failures are superseded for this revision.
- Confirmation route behavior rerun: `cd server && npx vitest run --config vitest.config.ts src/app/api/co-managed/inbound-confirmation/route.test.ts` — **1 file, 4 tests passed**.

This focused suite uses generated MIME and forged auth headers, production MIME mapping, local DB integration and the native admission/comment writer. It does not exercise a live Gmail/Microsoft tenant, external IMAP server, live DNS, or browser UI. Reviewer priority: inspect that no raw list/auth header can grant contact attribution, then inspect confirmation’s recipient binding and persistence/replay boundary.

At the starting revision `dc3735ab943e16e1bfb78b631c076039a671c61d`, the focused commands above were rerun:

- Provider/admission/confirmation/middleware: **12 files, 153 tests passed**.
- `src/test/integration/inboundEmailInApp.webhooks.integration.test.ts`: **47 tests passed**.
- `npm run test --workspace=@alga-psa/co-managed`: **19 files, 210 tests passed**.
- `npm run typecheck --workspace=@alga-psa/co-managed`, `NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p shared/tsconfig.json`, `npm run build:shared`, `npm run build --workspace=@alga-psa/emulator-msgraph`, and `npm run build --workspace=email-service`: passed.

The confirmation flow covers successful Gmail adapter, Microsoft Graph emulator, and IMAP MIME ingestion followed by authenticated confirmation and exactly one persisted comment. The integration tests include intra-organization, unsigned, and forwarded cases; they use generated DKIM signatures with controlled DNS-key fixtures, a Graph emulator, Gmail API stand-ins, and production IMAP MIME mapping. They are not live provider, live DNS, or browser interoperability evidence. Raw provider claims remain diagnostics only, and aligned DKIM supports contact-domain attribution only when the complete body is signed.

`NODE_OPTIONS=--max-old-space-size=8192 npx tsc --noEmit -p server/tsconfig.json` was attempted and exhausted the 8 GB V8 heap without a TypeScript diagnostic. `NODE_OPTIONS=--max-old-space-size=8192 npx nx build server --skip-nx-cache` produced no build progress for over 13 minutes while the host had exhausted swap; it was interrupted. Treat the full server build as incomplete due to environment resource pressure, not a source failure. The app server was not started.
