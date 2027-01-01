# Handlebars test-send repair

## Retry queue reproduction

The action used to pass unrendered content to `TenantEmailService`. With a denied rate-limit check, the service enqueued the payload before the base service could render it. The action returned `{ success: true, sentTo: "editor@example.invalid" }` even when a field contained an unclosed Handlebars block.

The regression uses the real tenant and base services. The fixture denies the rate-limit check, makes the retry queue ready, and spies on enqueue and provider delivery. To reproduce at `cde7de9ac0c1da8f434a8a75aed7bbde617edd0e`, copy only the repaired `server/src/test/unit/notifications/sendTestEmail.test.ts` into a disposable checkout of that revision and run the focused test.

```sh
cd server
npx vitest run src/test/unit/notifications/sendTestEmail.test.ts
```

| Fixture | Starting revision | Repair |
| --- | --- | --- |
| Draft subject, HTML and text, tested separately | Each case enqueued once, called the provider zero times and reported `sentTo`. | Each case returned a field error before the rate check, with zero enqueues and zero provider calls. |
| Stored subject, HTML and text, tested separately | Same false delivery confirmation and counts as draft. | Same early failure and zero counts as draft. |
| Valid rate-limited send | One enqueue, zero provider calls and a false delivery confirmation. | `Email rate limited` with zero enqueues, zero provider calls and no `sentTo`. |
| Valid draft and valid tenant template | One provider delivery per permitted send. | One provider call per permitted send. The draft subject is `[TEST] Draft standard` and both bodies take the false branch and contain ratings 1 through 5. The stored subject is `[TEST] Saved Office 365 migration` and the stored bodies are used. |
| Literal Handlebars syntax in the result | One provider call with the literal expression in all three fields. | One provider call with the literal expression in all three fields. A re-evaluation would replace it with the project name. |
| Provider rejection | The action returns the provider's failed result. | One provider call, zero enqueues and the same failed result. |

The original reproduction run had 7 failures and 4 passes. Each malformed result now reads `Cannot render SURVEY_PROJECT_CLOSED subject`, `Cannot render SURVEY_PROJECT_CLOSED html` or `Cannot render SURVEY_PROJECT_CLOSED text`. The warning is `Email template rendering failed` with the template name, field and parser position when available. The tests check that a credential sentinel, synthetic link and registry sample value are absent from the result and all captured logs. The repaired suite also checks an empty rendered text part and a hypothetical queued service result. Expected count for the focused repaired suite is 13 passes.

## Verification inbox

[Historical redacted SMTP captures](verification-smtp.md) record the original plan's passing baseline and shared-renderer run. The earlier guide, both walkthrough videos, both inbox exports and both verification screenshots returned HTTP 200 during this repair round. [Earlier HTML guide](http://100.117.103.107:8787/index.html)

Fresh loopback SMTP runs at the starting revision and with the repair each decoded two deliveries. The following fields matched byte for byte across those runs. The harness checked the full decoded subject and both bodies for template tags. Recipient addresses, message IDs and verification links were omitted from the capture excerpts.

- [Starting revision capture](repair-inbox-before.jsonl)
- [Repaired capture](repair-inbox-after.jsonl)

| Field | Example & Co | Client name omitted |
| --- | --- | --- |
| Subject | `Verify your email for Example & Co` | `Verify your email` |
| HTML introduction | `Welcome! Please verify your email address to activate your account for <strong>Example &amp; Co</strong>.` | `Welcome! Please verify your email address to activate your account.` |
| Text introduction | `Welcome! Please verify your email address to activate your account for Example & Co.` | `Welcome! Please verify your email address to activate your account.` |

Use the [SMTP harness](verification-smtp-harness.ts.txt) in each checkout to repeat the two deliveries without the web app. It seeds and checks the English stock database row against the migration template. The named case calls `sendVerificationEmail` with the fixture client. The omitted case calls `TenantEmailService` with the same database processor and omits `registrationClientName`, since the sender requires a client. The harness uses the real SMTP provider and captures decoded messages on an ephemeral loopback port.

```sh
# Run from the checkout root with its dependencies installed and the workspace Postgres available.
export PGPASSWORD="$(cat secrets/postgres_password)"
export HANDLEBARS_DB_NAME="test_handlebars_smtp_$$"
export HANDLEBARS_DB_PORT=5432
export HANDLEBARS_DB_PASSWORD="$PGPASSWORD"
export HANDLEBARS_EVIDENCE_PATH="$(mktemp)"
fixture=packages/email/src/__tests__/verificationSmtpCapture.local.test.ts
createdb -h 127.0.0.1 -p "$HANDLEBARS_DB_PORT" -U postgres "$HANDLEBARS_DB_NAME"
cp docs/evidence/alga-2027-0003969/verification-smtp-harness.ts.txt "$fixture"
npm test --workspace @alga-psa/email -- verificationSmtpCapture.local.test.ts
cat "$HANDLEBARS_EVIDENCE_PATH"
rm "$fixture"
dropdb -h 127.0.0.1 -p "$HANDLEBARS_DB_PORT" -U postgres "$HANDLEBARS_DB_NAME"
unset PGPASSWORD HANDLEBARS_DB_PASSWORD
```

For the starting revision, copy the harness from the repaired checkout before running it. Compare the two redacted output files with `diff -u`.

## Renderer parity and escaping

The `database and event rendering parity` cases in `sendEventEmail.richTextNormalization.test.ts` compared all three fields from both paths with reply decoration disabled. These are the recorded expected outputs, asserted verbatim by both cases.

| Field | True branch with two rows | False branch |
| --- | --- | --- |
| Subject | `"A" & Co B <strong>prepared</strong>` | `empty <strong>prepared</strong>` |
| HTML | `<p>&quot;A&quot; &amp; Co B <strong>prepared</strong></p>` | `<p>empty <strong>prepared</strong></p>` |
| Text | `"A" & Co B prepared` | `empty prepared` |

The root and tenant processor suites cover HTML escaping for double braces, raw HTML for triple braces, unescaped subject and text fields, and empty missing variables. Malformed event subject and HTML fail before delivery. The email workspace tests retain malformed-field and provider-fallback coverage.

## Verification commands

```sh
npm test --workspace @alga-psa/email
npm test --workspace @alga-psa/notifications
npm run build --workspace @alga-psa/email
npm run build --workspace @alga-psa/notifications
npm run typecheck --workspace @alga-psa/email
npm run typecheck --workspace @alga-psa/notifications

cd server
NODE_OPTIONS=--max-old-space-size=12288 npm run typecheck
npx vitest run \
  src/test/unit/email/sendPasswordResetEmail.fallback.unit.test.ts \
  src/test/unit/notifications/sendEventEmail*.test.ts \
  src/test/unit/notifications/sendTestEmail.test.ts

# Local Postgres with a disposable test database name. The suites bootstrap from migrations.
DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER_ADMIN=postgres DB_USER_SERVER=app_user \
  DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)" \
  DB_PASSWORD_SERVER="$(cat ../secrets/db_password_server)" \
  TEST_DB_NAME="test_handlebars_repair_$$" \
  npx vitest run --reporter=verbose \
  src/test/integration/surveyEmailTemplates.integration.test.ts \
  src/test/integration/surveyTriggerDispatch.integration.test.ts
```

| Prescribed suite | Passed | Final skips |
| --- | ---: | ---: |
| Email workspace | 671 | 0 |
| Notifications workspace | 234 | 0 |
| Server password reset, event and test-send unit tests | 66 | 0 |
| Migrated PostgreSQL survey suites | 7 | 0 |
| **Total** | **978** | **0** |

The starting comparison was 968 passes. The increase comes from ten additional test-send cases. Two SMTP harness runs each passed one separate test and decoded two deliveries.

The first survey attempt passed the two template tests. The 60-second cold migration hook timed out and skipped the five dispatch cases for matched ticket, unmatched ticket, matched project, real ticket sender and real project sender. The PostgreSQL rerun used the ready migration cache and executed all seven cases. A repeat of the email workspace run during project compilation hit the 5-second timeout in `rawFromGuard.test.ts`. The suite passed on rerun with `--testTimeout=20000`. The default email workspace configuration excludes `TenantEmailService.rateLimit.concurrency.db.test.ts` and `outboundDiagnostics.db.test.ts`; those separate database suites were outside these runs.

| Sender path | Coverage |
| --- | --- |
| Email verification | `sendVerificationEmail.test.ts` and the fresh SMTP harness runs |
| Password reset | `sendPasswordResetEmail.fallback.unit.test.ts` |
| Portal invitation | `sendPortalInvitationEmail.test.ts` |
| Team invitation | `sendTeamInvitationEmail.test.ts` |
| `SURVEY_TICKET_CLOSED` | `surveyTriggerDispatch.integration.test.ts`, real closed-ticket sender |
| `SURVEY_PROJECT_CLOSED` | `surveyTriggerDispatch.integration.test.ts`, real closed-project sender |

The email and notifications workspace builds and typechecks passed. The full server typecheck passed with a 12 GiB Node heap. The CE production build command `npm run build:ce` reached Turbopack compilation and failed with a permission error reading `secrets/tenants`. A CE Webpack build with prebuilt dependencies and a 12 GiB heap timed out after 180 seconds during compilation (exit 124). The full CE production build remains unverified locally. The app server was never started for these checks.
