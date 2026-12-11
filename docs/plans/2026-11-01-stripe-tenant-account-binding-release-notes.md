# Release note: Stripe imports require tenant credentials

Tenant payment operations and Stripe customer/card imports no longer use the platform Stripe account when a tenant has not configured its own credentials. Tenants that previously relied on this fallback must connect their Stripe account in **Billing settings** before tenant payments or imports can resume.

The saved credentials are verified and bound to their Stripe account. Existing tenants with their own saved credentials and no prior binding are bound safely on first use after Stripe account identity is verified and persisted. Replacing credentials with keys for a different account is rejected; an operator must review the account change before the binding is changed.

## Who is affected and how to check before upgrading

A tenant depends on the removed fallback only if it has Stripe payment activity (customer mappings, saved cards, autopay enrollments or open payment links) but no enabled Stripe configuration with its own secret key. Run this read-only check on the application database before upgrading; any tenant it returns must connect its own Stripe account in **Billing settings → Integrations → Payments** first:

```sql
SELECT t.tenant,
       (SELECT count(*) FROM client_payment_customers c WHERE c.tenant = t.tenant AND c.provider_type = 'stripe') AS stripe_customer_mappings,
       (SELECT count(*) FROM payment_methods m WHERE m.tenant = t.tenant AND m.provider_type = 'stripe' AND NOT m.is_deleted) AS saved_cards
FROM (SELECT DISTINCT tenant FROM client_payment_customers WHERE provider_type = 'stripe'
      UNION SELECT DISTINCT tenant FROM payment_methods WHERE provider_type = 'stripe' AND NOT is_deleted) t
WHERE NOT EXISTS (
  SELECT 1 FROM payment_provider_configs p
  WHERE p.tenant = t.tenant AND p.provider_type = 'stripe' AND p.is_enabled AND p.credentials_vault_path IS NOT NULL
);
```

For the hosted service, a read-only inventory taken on 2026-11-22 found every enabled Stripe configuration (30) holds its own tenant key, each key verifies to a distinct Stripe account, none equals the platform key, and every tenant with saved cards or autopay enrollments (3 tenants, 27 enrollments) has enabled tenant credentials. Two tenants with only historical customer mappings have disabled configurations and no active cards or open links; they are unaffected until they reconnect. Tenants with their own keys are bound to the verified account on first use, so their payments and autopay continue without action.
