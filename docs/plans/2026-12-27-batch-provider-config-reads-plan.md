# Batch email provider configuration reads

The email settings action issues one configuration query per listed provider. Batch these reads so loading a tenant's provider list uses at most four provider data queries and has at most one in flight per invocation. Calendar provider lists already use one query.

## Current paths on main

Verified against `origin/main` at `0af14a8f19c667dcd1ac73d4ecc21d95946eee21`. The relevant source and existing query-count tests match the plan branch before this commit.

### Email

`packages/integrations/src/actions/email-actions/emailProviderActions.ts` owns `getEmailProviders`. The earlier path without `email-actions/` has moved. The action authenticates with `withAuth`, checks `requireOutboundEmailReader`, and selects `PROVIDER_COLUMNS` for the authenticated tenant in `created_at DESC` order. It has no active, mailbox, or vendor filter. A `Promise.all` runs one Google, Microsoft, or IMAP config query per matching provider. The IMAP branch can also read an issuer-bound refresh credential to compute public connection indicators.

The action is re-exported through `packages/integrations/src/actions/email-actions/index.ts` and `packages/integrations/src/actions/index.ts`. Consumers under `packages/integrations/src/components/email/` are:

| File | Call site |
| --- | --- |
| `EmailProviderConfiguration.tsx` | `loadProviders` and `pollForResyncRecovery` |
| `admin/EmailSettings.tsx` | `loadInboundProviders` |
| `admin/InboundEmailRulesManager.tsx` | `loadProviders`, to build the provider-name map |
| `forms/InboundEmailRuleForm.tsx` | Initial load in the effect, through the public actions barrel |

Both `EmailProviderService.getProviders` implementations (`packages/integrations/src/services/email/EmailProviderService.ts` and `server/src/services/email/EmailProviderService.ts`) already batch vendor reads following PR #3716. They return internal service models. The settings action has its own selected columns, IMAP credential handling, and public projection.

### Calendar

`getProviders` is implemented in three files:

- `ee/packages/calendar/src/lib/services/calendar/CalendarProviderService.ts` owns the live EE path.
- `packages/integrations/src/services/calendar/CalendarProviderService.ts` and `server/src/services/calendar/CalendarProviderService.ts` are legacy copies marked as test-reachable. `server/src/services/CalendarProviderService.ts` re-exports the server copy.
- `packages/ee/src/lib/services/CalendarProviderService.ts` re-exports `packages/ee/src/lib/services/calendar/CalendarProviderService.ts`, which exports the inert class from `packages/ee/src/lib/calendarStubs.ts`.

PR #3717 removed vendor reads from all three concrete list methods. Each uses one tenant-scoped query, orders by `created_at DESC`, applies the optional `userId`, `providerType`, `isActive` (including `false`), and `calendarId` filters, and maps through `toProviderSummary` with `provider_config: undefined`. Query failures still surface as `Failed to fetch calendar providers: …`. Single-provider config hydration stays in `getProvider`.

Live calls to the EE list method are:

- `ee/packages/calendar/src/lib/actions/integrations/calendarActions.ts` uses it in `getCalendarProvidersImpl` for the current user and in `createCalendarProviderImpl` for duplicate lookup and unique-constraint recovery. `ee/packages/calendar/src/components/calendar/CalendarIntegrationsSettings.tsx` calls the EE action exported from `ee/packages/calendar/src/actions/index.ts`. `packages/integrations/src/actions/calendarActions.ts` also exposes an edition-gated delegate.
- `ee/packages/calendar/src/lib/eventBus/subscribers/calendarSyncSubscriber.ts` uses it in `handleScheduleEntryCreated`, `handleScheduleEntryUpdated`, and `handleScheduleEntryDeleted`.
- `ee/packages/calendar/src/lib/jobs/handlers/calendarWebhookMaintenanceHandler.ts` uses it in `verifyGoogleCalendarProvisioning`. That handler hydrates providers serially before registering subscriptions. `ee/packages/calendar/src/lib/services/calendar/CalendarWebhookMaintenanceService.ts` also hydrates Microsoft renewal candidates serially, with per-provider warning and skip behavior.
- `packages/integrations/src/actions/integrationHealthActions.ts` uses it in `calendarSyncSource` for the current user's active providers on EE. `scripts/calendar-fixtures/provision.ts` uses it to check for existing fixtures. All three implementations export a `getCalendarProviderConfigs` wrapper with no other tracked TypeScript references.

## Implementation

1. Change only the email action's read path. Keep the authorization check, tenant context, and ordered base query. Group the returned provider IDs by recognized vendor. Query each populated vendor table once with the existing `tenantDb(knex, tenant)` facade and `whereIn('email_provider_id', ids)`, awaiting each query before starting the next. Skip empty groups. Preserve each table's current explicit select list. The migrated schema enforces one row per `(email_provider_id, tenant)`.
2. Index each result set by `email_provider_id` and enrich providers in base-query order. Keep providers with missing config and retain the absent config shape. Keep the current Google label and Microsoft/IMAP folder defaults. Preserve selected fields such as Microsoft delivery and subscription status, Google watch state, and IMAP trusted authentication service IDs. Keep the IMAP issuer URL guard, secret-name derivation, and stored-token override. Await each eligible IMAP secret lookup in the ordered pass so a tenant with many IMAP accounts also avoids concurrent secret-store fan-out.
3. Keep `toPublicProvider` as the final allowlist. Preserve authorization denial as `{ providers: [], error: access.message }` and keep the existing log and `{ providers: [] }` response on list, vendor batch, or eligible IMAP secret lookup failure. Keep tenant setup and authorization outside that data-read catch.
4. Keep the batching code local to the action module. Follow the sequential query pattern in `EmailProviderService` and retain the action's distinct projection and credential handling without extracting a shared loader.

## Out of scope

- Calendar summary and detail changes, serial maintenance optimizations, legacy copy consolidation, and edition wiring.
- Provider writes, OAuth, webhook behavior, polling cadence, permission changes, pagination, ordering tie-breakers, schema changes, and indexes.

## Risks

- A batch failure can affect multiple rows at once. Keep the existing whole-list failure result and avoid partial output or per-provider retry queries. Missing config is valid and leaves the base provider visible.
- Each invocation builds fresh maps and rereads eligible secrets. Like the current multi-statement read, a concurrent update or delete can change what is visible between statements. Preserve that contract without shared caches or a new transaction. Serial secret lookups can increase latency for IMAP-heavy lists. Measure that separately from the DB query budget.
- Every vendor read needs both tenant scope and IDs originating from that tenant's base list. The three config tables have tenant-prefixed lookup indexes and are distributed by tenant where Citus is enabled. Inspect representative `EXPLAIN` output on PostgreSQL and Citus if available. Confirm the explicit tenant predicate supports shard routing and check representative large ID lists for scan cost and bind size before considering chunking.

## Verification

1. Add a migrated-PostgreSQL integration test that invokes the real `getEmailProviders` action with controlled auth and secret dependencies. Use fixtures with several of each vendor, interleaved creation times, active and inactive providers, missing vendor rows, null and nonempty filters, and two tenants reusing a provider ID where the schema permits it. Cover empty and single-vendor tenants and an IMAP issuer match, mismatch, and absent stored credential.
2. Against identical fixtures, compare the pre-change and batched action results as full ordered public objects and serialized payloads. Assert missing-config output, filter defaults, trusted authentication service IDs, and IMAP public connection indicators. Seed sentinel credentials and assert their values never appear in the public payload.
3. On an isolated Knex connection, count provider data SQL independently of setup, auth and any secret-backend SQL. Associate query start/response/error events by query ID and record peak in-flight data reads. Use a delayed query fixture and a pool with more than one connection so the old parallel path demonstrably overlaps. Record the baseline of one base read plus one config read per recognized provider. Prove the new action uses one base read plus one read per populated vendor, with a ceiling of four and peak overlap of one. Repeat at higher provider counts, and separately instrument eligible IMAP secret calls for one in flight and zero calls for mismatched issuers.
4. Inject a vendor-query error after a successful batch and a secret-store rejection after successful SQL. Assert the same empty response and logging with no partial results. Pin the authorization denial result and zero provider data queries. Run the existing email authorization, security, trusted authentication service ID, and UI resync tests.
5. Run `server/src/test/integration/calendar/getProvidersQueryCount.integration.test.ts` for all three calendar copies. Its mixed-vendor fixture covers one query with zero config SQL, ordering, filter combinations, tenant isolation, and full detail hydration when requested. Also run `server/src/test/integration/emailProviderGetProviders.integration.test.ts` to retain the existing internal email service query-count contract.
