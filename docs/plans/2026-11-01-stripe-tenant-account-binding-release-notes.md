# Stripe account verification for tenant payments

Tenant payments, saved cards, saved bank accounts, and Stripe imports require an enabled connection with credentials for the tenant's own Stripe account. AlgaPSA checks the identity returned by Stripe against the stored tenant binding and, where required, the platform account. Legacy connections without a binding persist it on first verified use. Reconnecting with a different account requires operator review of the binding and existing payment data.

Other changes in behaviour:

- Connecting or disconnecting Stripe, changing payment settings, saving the webhook secret, and retrying webhook setup require permission to update billing.
- A disconnected connection starts no new charges, setups, or imports. Bank debits that were already submitted continue to settle, using the tenant's saved credentials. Keep those credentials available until the debits settle.
- Saved payment methods are checked against the customer in the tenant's Stripe account. Cards and bank accounts are checked at different points:

| When AlgaPSA checks | Saved card | Saved bank account |
| --- | --- | --- |
| Setup completes | Yes | Yes. An account awaiting microdeposit verification is accepted before it is attached. |
| Auto-pay enrollment | Yes | Yes, including its authorization |
| Stripe import (review, and again before saving or enrolling) | Yes | Yes |
| Made the default | No | Yes, including its authorization |
| Before an auto-pay charge or debit | No | Yes, including its authorization |

## Upgrade note: `STRIPE_PLATFORM_ACCOUNT_ID`

`STRIPE_PLATFORM_ACCOUNT_ID` is the account ID (`acct_...`) that belongs to the platform. It is not a secret.

| Installation | Platform Stripe key (`stripe_secret_key` app secret or `STRIPE_SECRET_KEY`) | Setting missing |
| --- | --- | --- |
| Hosted | Configured or not | Tenant Stripe is refused. Set the platform account ID. |
| Self-hosted | Configured | Tenant Stripe is refused. Set the platform account ID. |
| Self-hosted | Not configured | Tenant Stripe works. No action. |

- An installation is self-hosted when it has a license state record, which the appliance creates at install and other installations create when a license or trial is recorded. An installation without one counts as hosted, including a self-hosted Compose or Helm install that has never recorded a license or trial. Such an install must set the account ID or record its license first.
- If the platform key cannot be looked up, the setting is treated as required.
- Whenever the setting is present it is enforced.
- The application server and the Temporal worker (which runs tenant auto-pay) must agree: give both the same value, and configure the platform key on both or on neither.
- Helm: set `stripe.platformAccountId` on the application chart and on the `temporal-worker` chart. Compose: set `STRIPE_PLATFORM_ACCOUNT_ID` in the environment used by the stack.

Deployments that need the setting before this release is rolled out:

| Deployment | Values file (deployment configuration repository) |
| --- | --- |
| Hosted application server (blue and green) | `alga-psa/hosted.values.yaml` |
| Hosted Temporal worker | `temporal-worker/hosted.values.yaml` |
| Sebastian application server (blue and green) | `alga-psa/sebastian.values.yaml` |
| Sebastian Temporal worker | `temporal-worker/sebastian.values.yaml` |
| Any other non-appliance EE installation that uses tenant Stripe payments and has no license state record or has a platform key | Its own values or environment |

None of the four values files sets it today. The workflow worker and email service do not run tenant payments.

## Before deploying

1. Where the table above requires it, verify the platform account ID with an authorized Stripe administrator and set `STRIPE_PLATFORM_ACCOUNT_ID` on the application server and the Temporal worker. The hosted operator key currently receives `403 more_permissions_required` from `GET /v1/account`. Obtain the platform ID independently or have an authorized operator enable Account Read and verify it. SaaS account recovery and operator linking still require Account Read on the operator key.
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

4. Check for bank debits that are submitted and not yet settled. A tenant that has no Stripe credentials of its own cannot reconcile such a debit after the upgrade. Let it settle before upgrading, or add the tenant's own credentials for the account that holds the debit. The audit script does not report these.

## Hosted evidence

The December 19 read-only inventory counted 31 readable enabled configurations. The November 22 account inventory had 30 successful tenant lookups and 30 distinct account IDs. That inventory could not establish the platform account ID.

The December 19 follow-up again found 31 readable enabled configurations. Thirty keys returned distinct account identities, all for configurations without a stored binding. One account lookup returned HTTP 401. That configuration had no mapped customers, active cards, auto-pay enrollments, or open links. The two inventories contain aggregate counts, so they cannot establish whether the same 30 tenants succeeded both times. The active hosted deployment had no trusted platform ID configured, and its operator account lookup again returned `403 more_permissions_required`. Platform exclusion remains unknown across the enabled population.

Before rollout, configure the verified platform identity on the server and the Temporal worker, resolve the denied tenant lookup, and rerun the hosted audit. Review any shared or platform account assignments and binding mismatches before enabling tenant payments on the new release.
