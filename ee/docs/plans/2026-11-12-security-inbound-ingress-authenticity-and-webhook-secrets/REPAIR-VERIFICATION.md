# Offline ingress repair verification

## Application behavior

- The Stripe fixture called the application registration hook that Next awaits during startup. The EE startup check refused cutover with 129 enabled tenants whose registered Stripe endpoints still use the legacy URL. It also refused cutover when population discovery failed. After one endpoint migrated, three tenants across the remaining population and a platform-signed delivery dispatched to their expected tenants. The invalid-signature case made 129 in-memory verification attempts, including the platform key, and performed zero database, endpoint-discovery or secret-provider calls. The mixed fixture separately verified two legacy tenants among 135 enabled tenants. Retirement returned 410 without verification or discovery.
- The PostgreSQL rename fixture created and edited a webhook through the normal settings action without changing its token. A rejected request using the encoded former name and an unexpected name produced no dispatch or sample capture. The stored delivery, read-only action list and detail, and REST list and detail omitted the credential. Verified delivery through the renamed parameter dispatched, kept repeated diagnostics and removed matching credential copies. The historical fixture covered a rejected row already marked scrubbed.
- The Exchange fixtures used ordered synthetic Graph headers, real ticket matching, live authorization checks against fixture records, and real comment or quarantine writes. Mailbox and authenticated SMTP submissions produced the intended ticket and author. The connector and unconfigured receiver left ticket/comment state unchanged. Native transport evidence is open in [Prepare Human Review](INGRESS-REVIEW-WALKTHROUGH.md#prepare-human-review-evidence).

## Test commands and results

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

## Builds and typechecks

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

## Seattle handoff

The application container was running on arrival and was stopped before editing. The source timer, source service, and stack service are inactive. The offline sentinel is `/run/user/1001/alga-draft-ingress-offline`. The user source service loads `~/.config/systemd/user/alga-workspace-source.service.d/90-draft-ingress-offline.conf`. The system stack service loads `/run/systemd/system/alga-workspace-stack.service.d/90-draft-ingress-offline.conf`. Both unit conditions prevent reconciliation while the sentinel exists.

When live review is authorized, apply pending migrations through the managed setup while the application is stopped. Remove the two drop-ins and the sentinel, reload the system and user systemd managers, and start the user source timer. Reconcile to the published revision and verify the active build before recording live evidence. The existing review guide and recordings remain available through the peer service on port 3090. GitHub reports a merge conflict against `main` on PR #5157.
