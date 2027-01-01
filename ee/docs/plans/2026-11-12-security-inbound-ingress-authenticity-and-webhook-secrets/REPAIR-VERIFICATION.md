# Offline ingress repair verification

## Verified HMAC aliases and the IMAP fixture

The renamed-HMAC regression in `credentialProtection.db.test.ts` failed against `eb34f8a310c9c1c7ee061731c6185014c9bddb94` on disposable PostgreSQL 15. Verification and dispatch succeeded. The test then found the reusable signature in stored request metadata. The repaired suite passed all 13 cases. It checks the wire value across stored metadata, read-only action and REST history, and replay. It also checks mixed header values and arrays, unchanged hexadecimal diagnostics on fresh verified deliveries, deduplication, and zero dispatch with only the former signature.

The reader and `20270101061820_scrub_verified_inbound_delivery_signature_aliases.cjs` share the same header policy. With a retained configured authenticator, they remove matching aliases and keep distinct hexadecimal diagnostics. Without that evidence, historical bare and `sha256=` HMAC-shaped values are ambiguous. The policy drops these values from ordinary headers and user agents and fingerprints ambiguous correlation and idempotency values so retries can still deduplicate. The tests cover both cases on rows already marked scrubbed, including a default header present after the configured header was removed. The repaired writer records completion of alias filtering separately from the old scrub marker.

The disposable PostgreSQL 15 and Citus 12.1 fixtures each used 506 rows across two tenants and two batches per tenant. Webhook and delivery UUIDs overlapped across tenants. The harness applied the production schema and prior scrubs, checked tenant isolation and unchanged unaffected rows and exposure flags, and compared complete rows across a second run. See `/tmp/verified-ingress/migration-check.cjs` and `migration.log` in the Seattle workspace for the disposable fixture. The credential suite used a separate database on the disposable PostgreSQL instance. Seattle's review database and delivery fixtures were left intact.

To repeat the focused test, start a disposable PostgreSQL 15 instance with pgvector bound to loopback on port 5472. Run from `server/` and use credentials for that fixture only. The test bootstraps its named database when it does not exist.

```bash
CI=1 TEST_DB_NAME=verified_ingress_test DB_HOST=127.0.0.1 DB_PORT=5472 \
  DB_USER_ADMIN=postgres DB_USER_SERVER=app_user VITEST_RECYCLE_FORKS=1 REQUIRE_DB=1 \
  ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/inboundWebhooks/credentialProtection.db.test.ts
```

The Citus harness used a separately bound `citusdata/citus:12.1` instance on port 5473. It required a fresh `verified_migration` database on each container. Both disposable instances were removed after verification.

The IMAP test helper now supplies the parsed fixture's `tech@example.com` From address and uses the mailbox evidence builder's return type. All 11 mailbox-origin cases and the shared workspace typecheck passed. TS2345 was a fixture error on this PR.

The consolidated ingress suite passed 1,329 tests in 122 files. The PostgreSQL ingress suite passed 70 tests, and the API-key REST and project-task suites passed another 18. SCIM passed six and the signed-quote PDF and finalization suites passed 32. The shared, CE server, EE server, core, integrations, and Temporal typechecks exited zero. The shared, core, Temporal, and standalone email-service builds passed. Migration lint reported zero violations for the new migration.

The serial application builds use separate fresh output directories, two Next workers, constrained Turbopack and Rayon parallelism, and a private network and mount namespace with the workspace secrets masked. Both builds exited zero after generating 79 static pages each and completing the filesystem cache writes. The fresh CE and EE `BUILD_ID` values are `build-1798784390414` and `build-1798785169854`, respectively. Both output directories are under `/tmp/verified-ingress/`, and the temporary build swap was removed.

The standalone integrations build still exits one with `tsup: No input files`. The same command reproduced the error independently against an archive of fetched `origin/main` at `86d688f0477cad23e89892ad01ade6bcb8f92cea`. The integrations typecheck and Stripe route tests passed. This workspace's run logs are under `/tmp/verified-ingress/`.

Seattle's server container was running when this round arrived despite the inactive stack service. It was stopped through `alga-workspace-stack`. The source timer was stopped and the offline sentinel and unit conditions were restored before checkout edits. The sentinel is `/run/user/1001/alga-draft-ingress-offline`. The conditions are in `~/.config/systemd/user/alga-workspace-source.service.d/90-draft-ingress-offline.conf` and `/run/systemd/system/alga-workspace-stack.service.d/90-draft-ingress-offline.conf`. When live review is authorized, drain old ingress and replay writers and apply `20270101061820` through managed setup with the application stopped. Remove these two drop-ins and the sentinel, reload both systemd managers, restore the user source timer, and reconcile to the published revision. Confirm the active revision before collecting live evidence. The existing review guide remains available on port 3090.

Native Exchange evidence remains open for Prepare Human Review. Collect the verified receiver rules and configuration revision, sanitized mailbox and authenticated SMTP submissions tied to transport traces and the stored ticket and author, and connector quarantine evidence with no ticket changes. Capture missing or contradictory authentication evidence for any legitimate mail. Keep per-inbox receiver trust disabled where the receiving contract is unverified. The synthetic Graph tests and Seattle Graph emulator are documented in the [Exchange review walkthrough](INGRESS-REVIEW-WALKTHROUGH.md#prepare-human-review-evidence).

## Earlier rejected HMAC header repair

Start with `rejects the former HMAC header after a rename and protects delivery history` in `server/src/test/integration/inboundWebhooks/credentialProtection.db.test.ts`. Against `1ffa58a3aa9260d5bbd12863f53317e5d4a1d8cc`, the new test reached HTTP 401 with zero dispatch and then failed its persisted signature absence assertion. On the repaired code it passed. The test edits the header through the settings action and checks that the secret and vault reference survive the rename. It enables sample capture to establish that rejection leaves the webhook unchanged. It reads new and historical deliveries through the read-only actions and the real REST handlers before invoking the migration. The historical rows include both the Boolean-only marker and capture-time metadata. The valid delivery uses the current header and retains repeated query parameters and hexadecimal correlation and idempotency values.

The forward migration `20261229200000_scrub_rejected_inbound_delivery_headers.cjs` uses the existing header policy for rejected rows, with value-based redaction regardless of capture metadata. It writes only changed rows in tenant-scoped batches. Apply it after draining old writers. Existing exposure flags and rotation procedures still apply. Seattle later applied `20261229200000` in batch 4. Its prior migration history is preserved.

### Commands

Run the server suites from `server/`. The database variables below use an isolated database and credential file paths.

```bash
export TEST_DB_NAME=ingress_hmac_rename_20261229 DB_HOST=127.0.0.1 DB_PORT=5432
export DB_USER_ADMIN=postgres DB_USER_SERVER=app_user VITEST_RECYCLE_FORKS=1
export DB_PASSWORD_ADMIN=/home/alga/alga-psa/secrets/postgres_password
export DB_PASSWORD_SERVER=/home/alga/alga-psa/secrets/db_password_server

../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/inboundWebhooks/credentialProtection.db.test.ts

SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=2 \
  src/test/unit/inboundWebhooks src/test/unit/email/inboundSenderEvidence \
  src/test/unit/email/GmailAdapter src/test/unit/email/processInboundEmailInApp.threading.test.ts \
  src/test/unit/marketing src/test/integration/microsoftWebhookUnifiedQueue \
  src/test/unit/migrations/inboundWebhookMigrations.test.ts \
  src/test/unit/migrations/inboundWebhookPermissions.test.ts \
  src/test/unit/api/inboundWebhooksOpenApi.contract.test.ts \
  ../shared/lib/email/__tests__ ../shared/services/email/__tests__ ../packages/integrations/src/webhooks/stripe

../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/inboundWebhooks/{emailReplyAdmission,credentialProtection,ninjaOneWebhookRemediation,legacyStripePopulation}.db.test.ts \
  src/test/integration/quoteLinkDecision.integration.test.ts

TEST_DB_NAME=ingress_hmac_api_20261229 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/inboundWebhooksApiKey.db.test.ts \
  src/test/integration/inboundWebhooks/projectTaskInboundEvents.db.test.ts

cd ../ee/server
../../node_modules/.bin/vitest run --config vitest.unit.config.ts src/__tests__/unit/scimAuthentication.test.ts

cd ../..
npm -w @alga-psa/billing test -- tests/quote/quotePdfGenerationService.test.ts \
  tests/quote/quoteAcceptanceBlock.test.ts tests/quote/quoteAcceptanceFinalization.test.ts
```

The focused PostgreSQL suite passed 13 tests. The disposable Citus command was `bash /tmp/ingress-hmac-citus.sh` from the repository root. It ran `node /tmp/ingress-hmac-citus.cjs` against a loopback-bound `citusdata/citus:12.1` fixture database. The harness applied the repository webhook schema and all three prior scrubs, seeded two colocated tenants with overlapping webhook and delivery IDs, then ran the new tenant-scoped scrub and two full passes. It verified tenant isolation, 252 rejected rows over multiple batches, preservation of both verified rows and both configs, and identical results on the second full pass. The disposable container was removed at exit.

The consolidated ingress run passed 1,329 tests in 122 files. The isolated PostgreSQL ingress run passed 70 tests, including the focused credential suite. The additional PostgreSQL API-key and project-task run passed 18 tests. SCIM passed six tests. Quote PDF, acceptance and finalization passed 32 tests. Both test databases were removed.

### Offline app and workspace checks

The application builds ran serially in a private network and mount namespace, with loopback enabled and the workspace secrets directory masked. The application build output directories were fresh. The build driver and logs are under `/tmp/ingress-hmac-*` on the workspace.

```bash
NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck
NODE_OPTIONS=--max-old-space-size=14336 npm -w sebastian-ee run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w temporal-workflows run type-check
NODE_OPTIONS=--max-old-space-size=8192 npm -w temporal-workflows run build
NODE_OPTIONS=--max-old-space-size=8192 npm -w email-service run build

export NX_DAEMON=false NEXT_TELEMETRY_DISABLED=1 E2E_SKIP_APP_INIT=true
export NEXT_BUILD_CPUS=2 TURBO_TASKS_AVAILABLE_PARALLELISM=4 RAYON_NUM_THREADS=4
export NODE_OPTIONS=--max-old-space-size=8192
NEXT_DIST_DIR=.next-ingress-hmac-ce npm run build:ce
NEXT_DIST_DIR=.next-ingress-hmac-ee EDITION=ee USE_PREBUILT=true npm -w server run build:enterprise:turbo

npm -w @alga-psa/shared run build
npm -w @alga-psa/core run build
npm -w @alga-psa/integrations run build
NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/integrations run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/shared run typecheck
NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/tsc --noEmit -p packages/core/tsconfig.json
```

CE and EE typechecks passed. Both application builds exited zero after generating all 79 static pages and writing their filesystem caches. CE produced `build-1798574208839` and EE produced `build-1798574699738`. The build artifacts were moved outside the checkout, and both temporary swap files were removed.

The Temporal typecheck and build, the email-service build, the shared and core builds, and the integrations typecheck passed. The core standalone typecheck passed. The standalone shared typecheck exited two with TS2345 in `shared/lib/email/__tests__/mailboxOrigin.test.ts:14` because the fixture omits the required `from` field. Reproduction at an earlier revision of this same PR confirmed the fixture error was present there. The verified-delivery repair supplies the required IMAP fixture address and reruns the shared typecheck.

The standalone integrations build's `tsup` command exited one with `No input files`. The same command run with `npm --prefix "$baseline_stage/packages/integrations" run build` against a `git archive` of `1ffa58a3aa9260d5bbd12863f53317e5d4a1d8cc` reproduced the failure.

### Seattle and native Exchange

The app was running on arrival and was stopped before checkout edits. The server container stayed exited during verification. The source timer, source service, and stack service are inactive. The offline sentinel is `/run/user/1001/alga-draft-ingress-offline`. The guards are `~/.config/systemd/user/alga-workspace-source.service.d/90-draft-ingress-offline.conf` and `/run/systemd/system/alga-workspace-stack.service.d/90-draft-ingress-offline.conf`. For authorized live review, apply the new migration through managed setup with the application stopped. Remove the two drop-ins and the sentinel, reload both systemd managers, restore the user source timer, and reconcile to the published revision.

Native Exchange transport verification remains open. The synthetic Graph fixtures exercise real ticket matching and persistence. Prepare Human Review needs a verified receiving transport configuration and sanitized native mailbox, authenticated SMTP, and connector submissions correlated with transport traces. Capture the stored ticket and author for each legitimate submission, connector quarantine with ticket state preserved, and any missing evidence for legitimate mail. See [Prepare Human Review evidence](INGRESS-REVIEW-WALKTHROUGH.md#prepare-human-review-evidence).

## Earlier Stripe and rejected-query repair

### Application behavior

- The Stripe fixture called the application registration hook that Next awaits during startup. The EE startup check refused cutover with 129 enabled tenants whose registered Stripe endpoints still use the legacy URL. It also refused cutover when population discovery failed. After one endpoint migrated, three tenants across the remaining population and a platform-signed delivery dispatched to their expected tenants. The invalid-signature case made 129 in-memory verification attempts, including the platform key, and performed zero database, endpoint-discovery or secret-provider calls. The mixed fixture separately verified two legacy tenants among 135 enabled tenants. Retirement returned 410 without verification or discovery.
- The PostgreSQL rename fixture created and edited a webhook through the normal settings action without changing its token. A rejected request using the encoded former name and an unexpected name produced no dispatch or sample capture. The stored delivery, read-only action list and detail, and REST list and detail omitted the credential. Verified delivery through the renamed parameter dispatched, kept repeated diagnostics and removed matching credential copies. The historical fixture covered a rejected row already marked scrubbed.
- The Exchange fixtures used ordered synthetic Graph headers, real ticket matching, live authorization checks against fixture records, and real comment or quarantine writes. Mailbox and authenticated SMTP submissions produced the intended ticket and author. The connector and unconfigured receiver left ticket/comment state unchanged. Native transport evidence is open in [Prepare Human Review](INGRESS-REVIEW-WALKTHROUGH.md#prepare-human-review-evidence).

### Test commands and results

The PostgreSQL commands used a new test database and the local PostgreSQL service. These environment variables name credential files.

```bash
cd server
export TEST_DB_NAME=ingress_capacity_redaction_20261229 DB_HOST=127.0.0.1 DB_PORT=5432
export DB_USER_ADMIN=postgres DB_USER_SERVER=app_user VITEST_RECYCLE_FORKS=1
export DB_PASSWORD_ADMIN=/home/alga/alga-psa/secrets/postgres_password
export DB_PASSWORD_SERVER=/home/alga/alga-psa/secrets/db_password_server

../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/inboundWebhooks/{legacyStripePopulation,credentialProtection}.db.test.ts \
  src/test/unit/inboundWebhooks/{legacyStripeKeyring,legacyStripeReadiness}.test.ts

SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/unit/inboundWebhooks/legacyStripeReadiness.test.ts

SKIP_DB_TESTS=1 ../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=2 \
  src/test/unit/inboundWebhooks src/test/unit/email/inboundSenderEvidence \
  src/test/unit/email/GmailAdapter src/test/unit/email/processInboundEmailInApp.threading.test.ts \
  src/test/unit/marketing src/test/integration/microsoftWebhookUnifiedQueue \
  ../shared/lib/email/__tests__ ../shared/services/email/__tests__ ../packages/integrations/src/webhooks/stripe

../node_modules/.bin/vitest run --coverage.enabled=false --maxWorkers=1 \
  src/test/integration/inboundWebhooks/{emailReplyAdmission,credentialProtection,ninjaOneWebhookRemediation,legacyStripePopulation}.db.test.ts \
  src/test/integration/quoteLinkDecision.integration.test.ts

cd ../ee/server
../../node_modules/.bin/vitest run --config vitest.unit.config.ts src/__tests__/unit/scimAuthentication.test.ts

cd ../..
npm -w @alga-psa/billing test -- tests/quote/quotePdfGenerationService.test.ts \
  tests/quote/quoteAcceptanceBlock.test.ts tests/quote/quoteAcceptanceFinalization.test.ts
```

- Focused Stripe and credential regression run passed 18 tests in four files. The separate readiness rerun passed after adding the disabled endpoint case.
- Related ingress and sender-auth suites passed 1,312 tests in 119 files.
- The isolated PostgreSQL suites passed 69 tests in five files, including nine ticket admission tests, 21 NinjaOne tests and 23 quote-decision tests. The disposable database and two schema templates created by the runs were removed.
- EE SCIM passed six tests. Quote PDF, acceptance block, and finalization passed 32 tests in three files.

The Citus check ran `node /tmp/ingress-new-citus.cjs` against a loopback-only `citusdata/citus:12.1` container and the disposable `repair_check_cursor` database. It created colocated tenant-distributed tables with the repository webhook schema migrations, applied both prior scrubs, then seeded 252 rejected and two verified paths. The run crossed the 250-row batch boundary and used matching delivery and webhook IDs in different tenants. A tenant-scoped pass preserved the other tenant. The full migration removed all rejected queries, preserved both verified paths, set both rotation flags, and produced identical rows on a second run. The PostgreSQL regression exercised actual flagged rotation and rejection of the previous token.

### Builds and typechecks

```bash
NODE_OPTIONS=--max-old-space-size=14336 npm -w server run typecheck
NODE_OPTIONS=--max-old-space-size=14336 npm -w sebastian-ee run typecheck
NODE_OPTIONS=--max-old-space-size=8192 npm -w temporal-workflows run type-check
NODE_OPTIONS=--max-old-space-size=8192 npm -w temporal-workflows run build
NODE_OPTIONS=--max-old-space-size=8192 npm -w email-service run build

export NX_DAEMON=false NEXT_TELEMETRY_DISABLED=1 E2E_SKIP_APP_INIT=true
export NEXT_BUILD_CPUS=2 TURBO_TASKS_AVAILABLE_PARALLELISM=4 RAYON_NUM_THREADS=4
export NODE_OPTIONS=--max-old-space-size=8192
NEXT_DIST_DIR=.next-ingress-capacity-ce npm run build:ce
NEXT_DIST_DIR=.next-ingress-capacity-ee EDITION=ee USE_PREBUILT=true npm -w server run build:enterprise:turbo
npm -w @alga-psa/shared run build
npm -w @alga-psa/core run build
npm -w @alga-psa/integrations run build
NODE_OPTIONS=--max-old-space-size=8192 npm -w @alga-psa/integrations run typecheck
```

The builds ran serially. The build shell used a private network and mount namespace with an empty mount over the workspace secrets directory. Loopback was enabled within the private namespace during compilation. Each application build used a temporary 8 GiB swap file.

- Both application builds exited zero, completed their filesystem cache writes, and generated 79 of 79 static pages. CE wrote a fresh `BUILD_ID` of `build-1798569764949` and EE wrote `build-1798570457711`. Both output directories were moved outside the checkout, and the temporary swap files were removed.
- CE and EE workspace typechecks, the Temporal typecheck and build, and the standalone email-service, shared and core builds all exited zero.
- The standalone integrations build exited one because the existing `tsup` script has no input. The integrations workspace typecheck exited zero, both application builds compiled the integration routes, and the Stripe route suite passed.

### Seattle handoff

The application container was running on arrival and was stopped before editing. The source timer, source service, and stack service are inactive. The offline sentinel is `/run/user/1001/alga-draft-ingress-offline`. The user source service loads `~/.config/systemd/user/alga-workspace-source.service.d/90-draft-ingress-offline.conf`. The system stack service loads `/run/systemd/system/alga-workspace-stack.service.d/90-draft-ingress-offline.conf`. Both unit conditions prevent reconciliation while the sentinel exists.

When live review is authorized, apply pending migrations through the managed setup while the application is stopped. Remove the two drop-ins and the sentinel, reload the system and user systemd managers, and start the user source timer. Reconcile to the published revision and verify the active build before recording live evidence. The existing review guide and recordings remain available through the peer service on port 3090. GitHub reports a merge conflict against `main` on PR #5157.
