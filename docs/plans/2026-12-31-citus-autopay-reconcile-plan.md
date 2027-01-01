# Make the hourly auto-pay reconcile run on Citus

The hourly `autopay-reconcile` schedule fails in production before it looks at any tenant. Citus rejects the tenant list query with `0A000`. The per-tenant query behind it is rejected too, so both must change in the same release. This plan covers those queries, per-tenant isolation, the Citus tests, and the invoices missed while the check was failing.

Card: be242610-f726-4d00-b3c8-57768b85ec4b. Source read at `76b2672ff6`. No code has been changed.

## What the source and Citus show

### Table distribution

`scripts/lib/citus-shape-manifest.json` records the expected production shape. CI compares a freshly migrated Citus database with it.

| Table | Shape | Defined in |
| --- | --- | --- |
| `tenants` | distributed on `tenant` | manifest; other tables use `colocate_with => 'tenants'` |
| `payment_provider_configs` | **local** | `ee/server/migrations/20251124120000_create_payment_provider_tables.cjs` never distributes it |
| `invoice_autopay_attempts` | distributed, colocated with `tenants` | `ee/server/migrations/20260926091000_create_autopay_tables.cjs` |
| `billing_profile_autopay` | distributed, colocated with `tenants` | same migration |
| `client_billing_profiles` | distributed, colocated with `tenants` | `server/migrations/20260816000000_create_client_billing_profiles.cjs` |
| `invoices` | distributed | manifest; `20251203120000_add_currency_to_transactions_and_credits.cjs` checks it |

`payment_provider_configs` is the local side of the rejected join.

### Query probe

The queries were run on a disposable single-node `citusdata/citus:12.1` container (12.1.6, the image CI uses). The tables were cut down to the columns the queries read, with the distribution above. The production Citus version was not checked.

| Query | Result |
| --- | --- |
| Tenant list, before 2.1.1 (config EXISTS only) | Rejected: `direct joins between distributed and local tables are not supported` |
| Tenant list, 2.1.1 (config EXISTS or ACH EXISTS) | Rejected with the same error |
| ACH EXISTS alone | Runs, because both tables are colocated |
| One `SELECT DISTINCT tenant` per source table, then `tenants WHERE tenant IN (...)` | Runs |
| Current per-tenant missed-invoice query, literal and prepared | **Rejected**: `complex joins are only supported when all distributed tables are co-located and joined on their distribution columns` |
| Per-tenant query with a LEFT JOIN to the default profile and a JOIN to the mandate, prepared, seven executions | Runs, returns the expected rows |

This proves the query shapes. The integration tests below must still prove the real Knex queries on the fully migrated schema.

## Decisions

### 1. Tenant list

File: `ee/temporal-workflows/src/activities/autopay-activities.ts`, lines 56-65.

Replace the single query with three:

1. `payment_provider_configs`: distinct `tenant` where `provider_type = 'stripe'`, `is_enabled = true` and `settings->>'autopayEnabled' = 'true'`.
2. `invoice_autopay_attempts`: distinct `tenant` where `is_ach = true` and `(status = 'processing' OR ach_effects <> '{}'::jsonb)`.
3. Union the two lists in a JS `Set`, then select from `tenants` with `whereIn('tenant', ids)`. Skip this query when the set is empty.

Query 2 must not depend on the provider config. It keeps a tenant with a pending debit or an undelivered effect in the list after auto-pay is turned off. Query 3 preserves the current result, which only contains tenants that still exist.

These are deliberate cross-tenant reads and stay on the raw connection. Do not distribute `payment_provider_configs` in this card.

An error in any of the three queries fails the activity, so Temporal retries it and the failure stays visible.

### 2. Failure isolation

File: same, lines 66-86.

**Per tenant.** Wrap each tenant callback in its own `try/catch`, so the outer `Promise.all` never rejects because of one tenant. This covers the import-hold check and `AutopayService.create` as well.

**ACH recovery and invoice listing separately.** Within a tenant, give `reconcileStripeAchWork()` and `listAutopayReconcileWork()` separate `try/catch` blocks. ACH recovery still runs first. If it fails, the missed invoices are still listed. A held tenant is still skipped for both.

**Logging.** Log each failure at error level through `@alga-psa/core/logger` with `tenantId`, the stage (`setup`, `ach` or `list`), and the error code and message.

**Total failure.** If at least one tenant was attempted and every tenant failed at `setup` or `list`, throw after logging. A query that Citus rejects fails for every tenant, and swallowing it would turn this incident into a silent one. A partial failure returns the work from the healthy tenants.

**Temporal describe loop, lines 76-86.** `WorkflowNotFoundError` still returns the item. For any other error, log `tenantId`, `invoiceId` and the error, then drop that item for this run. The next hourly run checks it again. Failure to obtain the Temporal client still fails the activity.

**Starting workflows.** `autopayReconcileWorkflow` (`ee/temporal-workflows/src/workflows/invoice-autopay-workflow.ts`, line 138) also uses a bare `Promise.all`. One start that fails its three attempts fails the workflow while other starts may be pending. Use `Promise.allSettled` and log each rejection with the workflow logger. The successful path issues the same commands. Draft Implementation must check replay for a run that is open during deployment, and use `patched()` if the histories differ.

**ACH errors inside the service.** `reconcileStripeAchWork` already catches errors per attempt, but its warning omits the error. A Citus rejection there would be hidden. Add the error code and name to that warning, without Stripe payloads or bank details.

**Activity time limit.** The activity has five minutes and three attempts for all tenants. ACH recovery handles up to 100 attempts per tenant in sequence, with Stripe calls. The first successful run may meet a backlog. Each ACH attempt is claimed for an hour before work starts, so progress survives a retry, but a timeout loses the invoice list. Count the due ACH attempts per tenant before release. If the backlog could approach five minutes, split ACH recovery into its own activity.

### 3. Per-tenant query

File: `ee/server/src/lib/payments/AutopayService.ts`, lines 1045-1050.

Use joins in SQL:

- LEFT JOIN `client_billing_profiles` on `tenant`, `client_id` and `is_default = true`.
- INNER JOIN `billing_profile_autopay` on `tenant` and `billing_profile_id = COALESCE(invoices.billing_profile_id, default_profile.billing_profile_id)`.
- Keep the existing `NOT EXISTS` on `invoice_autopay_attempts`. It runs on Citus.
- Use `tenantDb(...).tenantJoin` if it can express these conditions. Otherwise join on `tenant` explicitly.

The joins cannot duplicate an invoice. A partial unique index allows one default profile per client, and the mandate's primary key is `(tenant, billing_profile_id)`.

Do not compare the timestamps in JS. PostgreSQL stores microseconds and a JS `Date` holds milliseconds, so `authorized_at <= finalized_at` could change at the boundary.

These rules must stay the same:

| Rule | Current behavior to keep |
| --- | --- |
| Status | `invoices.status = 'sent'` only |
| Finalized | `finalized_at` is not null and is within 7 days |
| Mandate | enabled, and `authorized_at <= invoices.finalized_at`, including equality; a null `authorized_at` does not match |
| Profile | the invoice's own profile wins; the client default is used only when it is null |
| Inactive default profile | still matches, because the current query does not check `is_active` |
| Prior attempts | an attempt in any status excludes the invoice from the missed list |
| Open attempts | `scheduled` and `processing`, with no age limit; an open attempt wins over a missed entry |
| Owner | `resolveInvoiceCollectionOwner` still filters the result |

Prove parity by running the old and new queries over the same fixtures on plain PostgreSQL and comparing sorted invoice IDs. Do this during Draft Implementation. The committed tests assert the expected IDs directly, so the old SQL is not kept in the repo.

`resolveInvoiceCollectionOwner` and the ACH paths read `payment_provider_configs`, `invoice_payment_links` and `email_sending_logs`, which are also local. The code read for this plan queries them one table at a time. The end-to-end test must run the real code against Citus to confirm it.

### 4. Tests

**New Citus suite:** `ee/temporal-workflows/src/__tests__/integration/autopayReconcile.citus.integration.test.ts`

- `server/vitest.config.ts` already includes this directory. It excludes `*.citus.integration.test.ts` unless `TEST_DB_BACKEND=citus`.
- Add the file to `citusRuntimeFiles` in `scripts/lib/citus-runtime-inventory.mjs`. Without that entry CI does not run it.
- Create the database with `createTestDbConnection` from `server/test-utils/dbConfig.ts`, as `workflowInvocationPersistence.integration.test.ts` does.
- In `beforeAll`, assert from `pg_dist_partition` that the five distributed tables are hash-distributed and colocated, and that `payment_provider_configs` is not hash-distributed. This stops the suite from passing on plain tables.
- Use the real `AutopayService`, activity code and collection-owner resolver. Mock the Stripe provider, Temporal client, email and event publishing. Reuse the fixture pattern in `ee/server/src/__tests__/integration/stripeAchAutopay.integration.test.ts`.

| Case | Setup | Assertion |
| --- | --- | --- |
| a. Tenant list | auto-pay on; auto-pay off with pending ACH; auto-pay off with only `ach_effects`; auto-pay off with no ACH; provider disabled | exactly the first three tenants are processed |
| a. Per-tenant query | explicit profile; null profile with default; mandate after finalization; equal timestamps; one microsecond either side; other statuses; 8 days old; prior attempt; open attempt older than 7 days | exact invoice IDs and `hasOpenAttempt` values |
| b. Stuck ACH, auto-pay off | submitted `processing` attempt, no webhook received, Stripe intent now `succeeded` | the hourly activity settles the attempt, records one payment, and `chargeSavedPaymentMethod` is never called; a second run adds nothing |
| b. Still pending at Stripe | same, intent still `processing` | attempt stays `processing`; no charge call |
| c. One tenant throws | three tenants, the middle one fails in ACH recovery, then in listing | the other two return their work; an ACH failure alone keeps that tenant's invoices; the log has `tenantId` and stage |

Case b must start from `listAutopayReconcileWork()` in the activity. Calling the service directly would skip the tenant list. Run case b through `autopayReconcileWorkflow` in the workflow unit suite, or invoke its two activities in order in the Citus suite, so the start step is covered too.

**Existing suites to extend:**

- `ee/temporal-workflows/src/activities/__tests__/autopay-activities.test.ts`: the new query sequence, an empty tenant set, total failure, and a describe error for one item. Its Knex mock is built around `whereExists` and must change.
- `ee/temporal-workflows/src/workflows/__tests__/autopay-reconcile-workflow.test.ts`: one failed start does not block the others.
- `scripts/tests/citus-execution.test.mjs`: rerun it after the inventory change.

**Commands.** The Citus lane needs a Citus 12.1 database and the combined CE and EE migrations. Follow the "Create database, role, and citus extension" and "Run combined CE+EE migrations" steps in `.github/workflows/citus-migration-smoke.yml`. The guest stack runs plain PostgreSQL on port 5432, so use a separate container and port.

```sh
# From server/, for this suite only
CI=true TEST_DB_BACKEND=citus REQUIRE_CITUS=1 \
DB_HOST=localhost DB_PORT=55432 DB_HOST_ADMIN=localhost DB_PORT_ADMIN=55432 \
DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=citus_test \
DB_USER_SERVER=app_user DB_PASSWORD_SERVER=citus_test \
TEST_DB_NAME=citus_runtime DB_NAME_SERVER=citus_runtime \
TEST_MIGRATIONS_DIR="$PWD/combined-migrations" \
npx vitest run ../ee/temporal-workflows/src/__tests__/integration/autopayReconcile.citus.integration.test.ts \
  --no-file-parallelism --coverage.enabled=false

# From ee/temporal-workflows/
npx vitest run src/activities/__tests__/autopay-activities.test.ts \
  src/workflows/__tests__/autopay-reconcile-workflow.test.ts

# From the repository root
npm run guard:citus-sql
node --test scripts/tests/citus-execution.test.mjs
```

CI runs the full lane with `node ../scripts/run-citus-runtime-tests.mjs` from `server/`. That runner rejects file filters. The first command is untested, because the suite does not exist yet.

Before the fix, run the new suite against the old code and confirm that cases a and b fail with the two Citus errors above.

### 5. Invoices missed while the check was failing

**When it started.** The rejected query arrived in commit `3b3e21ceb9` on 2026-09-26. `payment_provider_configs` has had no distribution step since it was created in November 2025. The check has therefore probably failed since the first production deployment of that commit. This is an inference. The confirmed failures are 00:00Z to 03:00Z on 2026-12-31.

Draft Implementation must establish the start with read-only evidence:

1. Find the first production deployment of a temporal-worker image containing `3b3e21ceb9`.
2. List `autopayReconcileWorkflow` executions in production Temporal, oldest first, and find any that completed.
3. Search the production temporal-worker logs for `listAutopayReconcileWork` with `0A000`.
4. Record how far back the Temporal history and the logs go. If neither reaches the first deployment, use that deployment date as the start.

If this workspace has no production access, ask the captain for these results. Do not guess the date.

**What recovers without a backfill.** Open attempts and ACH work have no age limit, so the first successful run finds them. Invoices finalized within the last 7 days are also found.

**What does not.** A `sent` invoice with no attempt, finalized more than 7 days before the first successful run, is never found.

**Decision.** Keep the 7-day window for the hourly job. If the failure lasted more than 7 days, run one backfill:

1. Let the per-tenant query accept an optional earlier `finalizedSince`. The schedule never passes it.
2. Run a read-only report of the missed invoices with tenant, invoice, age, balance, method type and owner.
3. Stop for the captain's approval. Starting these workflows charges cards and debits bank accounts, in some cases months after the invoice.
4. Start only approved invoices through `startInvoiceAutopayWorkflow`, in small batches. `prepareInvoiceAutopay` checks the balance, enrollment and existing attempts again before any charge.

Widening the hourly window instead would charge old invoices with no review.

The same concern applies to the last 7 days. The first successful run starts auto-pay for those invoices automatically. Run the report for that window before release, so the captain knows what will be charged.

**Related cards.** These can still hide invoices after this fix, and are not duplicates:

- e29d6210-f782-4dbb-9bbe-ec6c95076200: `finalized_at` stored as midnight. An enrollment made later the same day then fails `authorized_at <= finalized_at`. The report should list these separately.
- eec230b0-1f75-4cb3-a97e-c44dcce5e319: an invoice finalized again after a skipped run. The earlier workflow completed, and `ALLOW_DUPLICATE_FAILED_ONLY` refuses a second start while Temporal retains it. The backfill cannot start these either, and must report them.

### 6. Out of scope

- Distributing `payment_provider_configs` or any other local table.
- Changing the 7-day window of the hourly job.
- The fixes in e29d6210 and eec230b0.
- Changes to charging, retry, enrollment or mandate rules.
- Changes to the workflow ID reuse policy or the hourly schedule.
- Charging any missed invoice without the captain's approval.
- A general audit of Citus joins, or a new rule in `scripts/guard-citus-sql.mjs`.
- Alerting on failed scheduled workflows. This failure went unnoticed, so it deserves its own card.

## Order of work

1. Write the Citus suite and confirm it fails on the current code.
2. Change the tenant list and the per-tenant query together.
3. Add isolation, logging and the unit tests.
4. Establish when the failures began and run the read-only reports.
5. After deployment, confirm that an hourly run completes and that due ACH work goes down.
6. Get approval for the backfill, if one is needed, and run it.
