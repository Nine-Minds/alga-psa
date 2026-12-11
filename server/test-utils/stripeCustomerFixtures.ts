import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export type StripeCustomerFixtureRow = Record<string, unknown> & {
  tenant: string;
  stripe_customer_external_id: string;
};

/**
 * Seed a stripe_customers mapping the way production writes it: claim the
 * global stripe_customer_bindings row for the tenant first, then insert the
 * mapping. The composite FK stripe_customers_binding_owner_fk rejects a mapping
 * without its binding, and it also rejects one Stripe customer id being mapped
 * by two tenants.
 */
export async function insertBoundStripeCustomer(db: Knex | Knex.Transaction, row: StripeCustomerFixtureRow) {
  const scoped = tenantDb(db, row.tenant);
  await scoped.table('stripe_customer_bindings')
    .insert({ stripe_customer_external_id: row.stripe_customer_external_id, tenant: row.tenant })
    .onConflict('stripe_customer_external_id')
    .ignore();
  const [customer] = await scoped.table('stripe_customers').insert(row).returning('*');
  return customer;
}

/** Metadata that proves a Stripe customer belongs to a tenant (see stripeCustomerOwnership). */
export const stripeTenantMetadata = (tenant: string) => ({ tenant_id: tenant });
