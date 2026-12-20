# Stripe account verification for tenant payments

Tenant payments, saved cards, and Stripe imports require an enabled connection with credentials for the tenant's own Stripe account. AlgaPSA checks the identity returned by Stripe against the platform account and the stored tenant binding. Legacy connections without a binding persist it on first verified use. Reconnecting with a different account requires operator review of the binding and existing payment data.

## Before deploying

1. Verify the platform account ID with an authorized Stripe administrator. Set `STRIPE_PLATFORM_ACCOUNT_ID` to that ID on the EE server and any workers that run tenant payments. Without this setting, tenant Stripe verification fails closed. The hosted operator key currently receives `403 more_permissions_required` from `GET /v1/account`. Obtain the platform ID independently or have an authorized operator enable Account Read and verify it. SaaS account recovery and operator linking still require Account Read on the operator key.
2. Confirm that SaaS webhooks use the dedicated app secret `stripe_webhook_secret` or `STRIPE_WEBHOOK_SECRET`. If you accept platform license orders through the payment webhook, configure the app-level `stripe_payment_webhook_secret` for that endpoint as well. Tenant webhook signatures use the secret referenced by the enabled tenant payment configuration.
3. Run the read-only account audit with the application's database and secret-provider environment. Use aggregate output for shared review. Keep per-tenant output private.

```bash
cd ee/server
npx tsx scripts/stripe-fallback-continuity-audit.ts
```

Pass `--out=stripe-continuity-private.json` to write per-tenant exceptions to a new private file. The report counts readable credentials and successful account lookups separately. It checks resolved accounts for platform matches, duplicate assignments, stored binding mismatches, and credential fingerprint drift. It also flags disabled or missing credentials where there are Stripe customer mappings, active cards, enabled auto-pay, or open payment links. Exit code 2 means the report contains payment continuity exceptions. Exit code 1 means the audit failed to run.

| Audit result | Rollout action |
| --- | --- |
| Missing or unreadable credentials, missing publishable key, or disabled configuration with activity | Review active links, cards, and enrollments. Restore an enabled tenant connection before relying on Stripe payments. |
| Account lookup denied, failed, or returned no identity | Restore permission to retrieve the key's own account or replace the credential with a verified key for the same account. Repeat the audit. Payments, imports, and webhook settlement require a successful lookup. |
| Platform account identity unavailable | Supply the independently verified operator account ID and repeat the comparison for every enabled configuration. |
| Platform or shared account assignment | Assign a dedicated non-platform account to each affected tenant. Review existing customer and saved-card mappings before resuming payments. |
| Stored account binding or fingerprint mismatch | Restore the approved credentials or reconnect with an authorized key for the bound account. Review the mapping and payment migration before approving a different account. |
| Successful lookup without a prior binding | Confirm that the account belongs to the tenant and is distinct from the platform. AlgaPSA persists the first-use binding once verification succeeds. |

## Hosted evidence

The December 19 read-only inventory counted 31 readable enabled configurations. The November 22 account inventory had 30 successful tenant lookups and 30 distinct account IDs. That inventory could not establish the platform account ID.

The December 19 follow-up again found 31 readable enabled configurations. Thirty keys returned distinct account identities, all for configurations without a stored binding. One account lookup returned HTTP 401. That configuration had no mapped customers, active cards, auto-pay enrollments, or open links. The two inventories contain aggregate counts, so they cannot establish whether the same 30 tenants succeeded both times. The active hosted deployment had no trusted platform ID configured, and its operator account lookup again returned `403 more_permissions_required`. Platform exclusion remains unknown across the enabled population.

Before rollout, configure the verified platform identity in the server and workers, resolve the denied tenant lookup, and rerun the hosted audit. Review any shared or platform account assignments and binding mismatches before enabling tenant payments on the new release.
