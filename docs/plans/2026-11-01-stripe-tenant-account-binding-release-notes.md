# Release note: Stripe imports require tenant credentials

Tenant payment operations and Stripe customer/card imports no longer use the platform Stripe account when a tenant has not configured its own credentials. Tenants that previously relied on this fallback must connect their Stripe account in **Billing settings** before tenant payments or imports can resume.

The saved credentials are verified and bound to their Stripe account. Existing tenants with their own saved credentials and no prior binding are bound safely on first use after Stripe account identity is verified and persisted. Replacing credentials with keys for a different account is rejected; an operator must review the account change before the binding is changed.

## Who is affected and how to check before upgrading

After this change a tenant can take Stripe payments only if it has an enabled Stripe configuration whose own secret key can actually be read. Two kinds of tenant lose payments:

- tenants with Stripe payment activity — customer mappings, active saved cards, enabled auto-pay profiles, or open (active, unexpired) Stripe payment links — and no enabled, readable tenant credentials;
- tenants whose enabled configuration points at a secret that is missing or unreadable, or that lacks a publishable key. This is checked even when there is no activity yet.

A database query alone cannot find the second kind, because the configuration row only stores a pointer to the secret. Run the read-only audit before upgrading. It reads every tenant's secret through the application's own secret provider (env, filesystem or Vault, as configured) and never prints secret values. From `ee/server`, with the server's database and secret-provider environment:

```bash
npx tsx scripts/stripe-fallback-continuity-audit.ts --out=stripe-continuity.json
```

The command exits with code 0 when no tenant is at risk and 2 when at least one is. Each at-risk tenant is listed with its credential state (`no-config`, `disabled`, `no-credential-pointer`, `missing-secret`, `secret-read-error` or `missing-publishable-key`) and its activity counts. Every listed tenant must connect its own Stripe account in **Billing settings → Integrations → Payments** before the upgrade, or accept that its payments stop until it does.

For the hosted service, a read-only inventory on 2026-11-22 (before this audit existed) read the secret behind each of the 30 enabled Stripe configurations: all were present and each verified to a distinct Stripe account other than the platform account. Every tenant with saved cards or auto-pay enrollments (3 tenants, 27 enrollments) had enabled tenant credentials. Two tenants with only historical customer mappings had disabled configurations, no active cards and no open links. That inventory did not look for tenants whose only Stripe activity is an open payment link, so run the audit above against the hosted service before rollout. Tenants with their own readable keys are bound to their verified account on first use, so their payments and auto-pay continue without action.
