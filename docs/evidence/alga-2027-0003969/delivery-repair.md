# Email template delivery repair

## Worker image and notification mocks

The candidate image in run 53156302812 imported `@alga-psa/marketing/lib/posts` from GitHub's merge revision `15bbc6c6fe9a6218036724e1540a9136bc7d1e04`. The import reached `/app/packages/email/dist/index.js`, where Node failed to resolve Handlebars. The Temporal production stages link `/app/packages/node_modules` to the worker's dependency directory. The worker now declares the same Handlebars range as the email package. Both worker Docker targets already guard the marketing imports during the build. [Failed candidate image](https://github.com/Nine-Minds/alga-psa/actions/runs/53156302812/job/164606873582)

The CE and EE server runtime images install the root dependencies, which include Handlebars. The workflow-worker image installs the email workspace and retains the root dependencies. The email-service image installs the root dependencies and does not build the email workspace. No additional runtime dependency changes were needed. The root lockfile adds the workspace declaration and the worker lockfile adds the declaration and four package records.

Event delivery imports the shared renderer from the email package's renderer entry point. Tests can stub the root email delivery exports while the sender still invokes real Handlebars. The delimiter suite also exposes the real renderer in its email mock. The asset and co-managed SLA suites already use partial mocks. The inbound reply journey stubs the provider and the seat reply journey spies on the real service.

## Fresh verification

| Run | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Email workspace, 63 files | 671 | 0 | 0 |
| Notifications workspace, 24 files | 234 | 0 | 0 |
| Password-reset fallback, event and test-send unit suites, 8 files | 66 | 0 | 0 |
| Ticket delimiters | 26 | 0 | 0 |
| Asset check-in due, checkout acceptance and checkout receipt | 40 | 0 | 0 |
| Co-managed SLA, inbound reply journey and seat reply audience journey | 12 | 0 | 0 |
| Survey templates and dispatch, including both real sender branches | 7 | 0 | 0 |
| Uniform ticket subject and retry audience on the merge-only source overlay | 26 | 0 | 0 |
| Stored-template preflight tests | 3 | 0 | 0 |

The initial asset attempt used port 5472, where PostgreSQL was unavailable. All 15 check-in due, 15 checkout acceptance, and 10 checkout receipt cases skipped after three setup failures. The 78-test rerun used `TEST_DB_PORT=5432` and executed every case. The standard email workspace configuration excludes the rate-limit concurrency and outbound diagnostics database suites.

The CI merge revision introduced ticket audience behavior and the two companion unit files after this branch diverged. To verify the mock boundary locally, the merge revision's two suites, event sender, ticket subject helper and retry queue were staged as temporary colocated files with the repair's renderer import. The test imports pointed to those temporary modules. All 23 uniform-subject cases and three retry-audience cases passed with their original assertions and mocks. The temporary files were removed after the run.

The event suite verifies database and event output parity with blocks, false branches, multiple rows, escaped HTML and raw markup. The email and test-send suites cover malformed subject, HTML and text. The ready-queue cases assert zero enqueues and zero deliveries for malformed stored and draft fields. The survey output explicitly recorded the real closed-ticket and closed-project senders.

### Replay

From the repository root:

```sh
npm test --workspace @alga-psa/email
npm test --workspace @alga-psa/notifications
npm run build --workspace @alga-psa/email
npm run typecheck --workspace @alga-psa/email
npm run build --workspace @alga-psa/notifications
npm run typecheck --workspace @alga-psa/notifications
npm run build --workspace temporal-workflows
NODE_OPTIONS=--max-old-space-size=12288 npm run type-check --workspace temporal-workflows
node scripts/check-temporal-worker-packaging-contract.mjs
node --test scripts/tests/validate-email-templates.test.mjs
alga-workspace-stack build temporal-worker
git diff --check
```

From `server/`:

```sh
NODE_OPTIONS=--max-old-space-size=12288 npm run typecheck
npx vitest run --reporter=verbose \
  src/test/unit/email/sendPasswordResetEmail.fallback.unit.test.ts \
  src/test/unit/notifications/sendEventEmail*.test.ts \
  src/test/unit/notifications/sendTestEmail.test.ts

export DB_HOST=127.0.0.1 DB_PORT=5432 TEST_DB_PORT=5432
export DB_USER_ADMIN=postgres DB_USER_SERVER=app_user
export DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)"
export DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)"
export TEST_DB_NAME="test_email_delivery_$$"

npx vitest run --reporter=verbose \
  src/test/integration/ticketEmailDelimiters.test.ts \
  src/test/integration/assetCheckinDueEmail.integration.test.ts \
  src/test/integration/assetCheckoutAcceptanceLink.integration.test.ts \
  src/test/integration/assetCheckoutReceiptEmail.integration.test.ts \
  src/test/integration/coManagedSlaDelivery.db.test.ts \
  src/test/integration/journeys/inboundEmailToTicketReply.journey.integration.test.ts \
  src/test/integration/journeys/seatTechnicianEmailReplyAudience.journey.integration.test.ts

npx vitest run --reporter=verbose \
  src/test/integration/surveyEmailTemplates.integration.test.ts \
  src/test/integration/surveyTriggerDispatch.integration.test.ts
```

The email, notifications and Temporal workspace builds passed. The email, notifications and Temporal workspace typechecks and the 12 GiB server typecheck passed. The standalone Temporal dependency install completed in the local image build. Use the [PR checks](https://github.com/Nine-Minds/alga-psa/pull/5328/checks) to track the complete candidate image and downstream Production jobs on the repaired revision.

A build-only CE check from `server/` with `USE_PREBUILT=true EDITION=community NEXT_PUBLIC_EDITION=community NODE_OPTIONS=--max-old-space-size=12288 npm run build:turbo` reached compilation and failed reading the protected `secrets/tenants` directory. No secret permissions were changed.

## Pre-rollout scan

Build the email workspace and run the command from the repository root against a migrated PostgreSQL database. Use a role that can read every template row across tenants. Set PostgreSQL credentials through a password file or the environment.

```sh
npm run build --workspace @alga-psa/email
PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=your_migrated_database PGUSER=your_scan_role \
  node scripts/validate-email-templates.mjs
```

A clean scan reports template and field totals and exits 0. Exit 1 means a field failed or the scan could not complete. For each failed field, use the scope, tenant ID, name, language and field to find and correct the stored template. Custom templates have no language column. Rerun until the report shows zero invalid fields. The scanner uses an empty render context and checks Handlebars compilation and invocation. Use sender tests to verify output against business data.

The disposable Seattle database scan passed with 731 templates and 2,193 fields. After adding three fixture rows, including a custom template with absent HTML and text, the scan checked 734 templates and 2,200 fields. It exited 1 and reported three failures in the English system subject and French tenant HTML and text. Row counts remained unchanged. Output contained no parser fragments, template log-helper values or sensitive links.

## Historical delivery evidence

The prior live walkthrough and isolated SMTP captures show the two verification subjects and their matching body introductions, standard and draft survey sends, and rejection and recovery for a malformed draft. Those captures belong to the previous revision. This repair was verified with automated tests, build-only commands and local database fixtures. [Previous walkthrough](http://100.117.103.107:8787/review-ac362dc49fbb88f64d684e6f11a50964c21a3f18.html) · [Redacted SMTP evidence](test-send-repair.md)
