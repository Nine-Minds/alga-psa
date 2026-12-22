/**
 * Operator repair for an existing tenant ↔ Stripe customer mapping whose
 * customer carries no tenant metadata, which getOrImportCustomer refuses as
 * `unstamped`.
 *
 * Why each rule exists:
 *  - The binding alone proves nothing for mappings older than the bindings
 *    migration (20261031090000): it back-filled a binding for every existing
 *    stripe_customers row, right or wrong.
 *  - A subscription stamp alone proves nothing: ee/server stamps tenant_id on
 *    every subscription and checkout it creates for whichever customer happens
 *    to be mapped, so a wrong mapping produces "matching" subscriptions.
 *  - Creation provenance is therefore the primary rule: the mapping must have
 *    been written by tenant creation itself, in the same transaction as the
 *    tenant row (identical timestamps). Mappings written later (reactivation,
 *    email import, co-managed upgrade, operator link) are refused as
 *    `legacy_mapping` and need a manual decision.
 */

import type { Knex } from 'knex';
import type Stripe from 'stripe';
import { auditLog, tenantDb } from '@alga-psa/db';
import { stripeMetadataTenant, stripeMetadataTenants } from './stripeCustomerOwnership';

/** Max gap between tenants.created_at and stripe_customers.created_at for a creation-time mapping. */
export const CREATION_PROVENANCE_MAX_SKEW_SECONDS = 5;

export type StripeCustomerMetadataRepairRefusal =
  | 'no_mapping'
  | 'multiple_mappings'
  | 'legacy_mapping'
  | 'binding_mismatch'
  | 'customer_deleted'
  | 'customer_unavailable'
  | 'customer_names_other_tenant'
  | 'no_subscriptions'
  | 'subscription_names_other_tenant'
  | 'no_stamped_subscription';

export interface StripeCustomerMetadataRepairResult {
  outcome: 'stamped' | 'would_stamp' | 'already_stamped' | 'refused';
  refusal?: StripeCustomerMetadataRepairRefusal;
  detail: string;
  stripeCustomerId?: string;
}

export interface StripeCustomerMetadataRepairOptions {
  actor: string;
  reason: string;
  dryRun?: boolean;
}

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function refused(
  refusal: StripeCustomerMetadataRepairRefusal,
  detail: string,
  stripeCustomerId?: string,
): StripeCustomerMetadataRepairResult {
  return { outcome: 'refused', refusal, detail, stripeCustomerId };
}

export async function repairStripeCustomerTenantMetadata(
  knex: Knex,
  stripe: Stripe,
  tenantId: string,
  options: StripeCustomerMetadataRepairOptions,
): Promise<StripeCustomerMetadataRepairResult> {
  const actor = options?.actor?.trim();
  const reason = options?.reason?.trim();
  const dryRun = options?.dryRun === true;
  if (!dryRun && (!actor || !reason)) {
    throw new Error('repairStripeCustomerTenantMetadata requires a non-empty actor and reason');
  }

  const db = tenantDb(knex, tenantId);
  const mappings = await db.table('stripe_customers').select('stripe_customer_id', 'stripe_customer_external_id', 'created_at');
  if (mappings.length === 0) return refused('no_mapping', 'tenant has no stripe_customers row');
  if (mappings.length > 1) return refused('multiple_mappings', `tenant has ${mappings.length} stripe_customers rows`);
  const mapping = mappings[0];
  const stripeCustomerId: string = mapping.stripe_customer_external_id;

  const tenant = await db.table('tenants').first('created_at');
  const skewSeconds =
    tenant?.created_at && mapping.created_at
      ? Math.abs(new Date(mapping.created_at).getTime() - new Date(tenant.created_at).getTime()) / 1000
      : Number.POSITIVE_INFINITY;
  if (!(skewSeconds <= CREATION_PROVENANCE_MAX_SKEW_SECONDS)) {
    return refused('legacy_mapping', 'legacy mapping: verify by hand (mapping was not written by tenant creation)', stripeCustomerId);
  }

  const binding = await db
    .unscoped('stripe_customer_bindings', 'Repair proof: the global owner of the mapped Stripe customer id')
    .where({ stripe_customer_external_id: stripeCustomerId })
    .first();
  if (!binding || binding.tenant !== tenantId) {
    return refused('binding_mismatch', binding ? 'binding names another tenant' : 'mapping has no binding', stripeCustomerId);
  }

  let response: Stripe.Customer | Stripe.DeletedCustomer;
  try {
    response = await stripe.customers.retrieve(stripeCustomerId);
  } catch (cause) {
    return refused('customer_unavailable', `could not retrieve the Stripe customer: ${String(cause)}`, stripeCustomerId);
  }
  if (response.deleted) return refused('customer_deleted', 'the mapped Stripe customer is deleted', stripeCustomerId);
  if (response.id !== stripeCustomerId) {
    return refused('customer_unavailable', 'Stripe returned a different customer id', stripeCustomerId);
  }
  const customer = response as Stripe.Customer;
  if (stripeMetadataTenant(customer) === tenantId) {
    return { outcome: 'already_stamped', detail: 'customer metadata already names this tenant', stripeCustomerId };
  }
  if (stripeMetadataTenants(customer).length > 0) {
    return refused('customer_names_other_tenant', 'customer metadata names another tenant or conflicting tenants', stripeCustomerId);
  }

  const subscriptions: Stripe.Subscription[] = [];
  for await (const subscription of stripe.subscriptions.list({ customer: stripeCustomerId, status: 'all', limit: 100 })) {
    subscriptions.push(subscription);
  }
  if (subscriptions.length === 0) return refused('no_subscriptions', 'customer has no subscriptions', stripeCustomerId);
  if (subscriptions.some((s) => stripeMetadataTenants(s).some((t) => t !== tenantId))) {
    return refused('subscription_names_other_tenant', 'a subscription on the customer names another tenant', stripeCustomerId);
  }
  const stampedIds = subscriptions.filter((s) => stripeMetadataTenant(s) === tenantId).map((s) => s.id);
  const recorded = stampedIds.length
    ? await db.table('stripe_subscriptions').whereIn('stripe_subscription_external_id', stampedIds).pluck('stripe_subscription_external_id')
    : [];
  if (recorded.length === 0) {
    return refused('no_stamped_subscription', 'no subscription both names this tenant and is recorded for it', stripeCustomerId);
  }

  if (dryRun) {
    return { outcome: 'would_stamp', detail: `proof holds (${recorded.length} recorded stamped subscription(s))`, stripeCustomerId };
  }

  await stripe.customers.update(stripeCustomerId, {
    metadata: { tenant_id: tenantId, repaired_by_operator: actor! },
  });
  await auditLog(knex, {
    tenant: tenantId,
    userId: UUID_LIKE.test(actor!) ? actor : undefined,
    operation: 'stripe_customer_metadata_repair',
    tableName: 'stripe_customers',
    recordId: mapping.stripe_customer_id,
    changedData: {},
    details: {
      tenant: tenantId,
      actor,
      reason,
      stripe_customer_external_id: stripeCustomerId,
      stamped_metadata: true,
      proof: {
        creation_skew_seconds: skewSeconds,
        binding_tenant: binding.tenant,
        subscriptions_seen: subscriptions.length,
        recorded_stamped_subscriptions: recorded,
      },
      repaired_at: new Date().toISOString(),
    },
  });
  return { outcome: 'stamped', detail: 'customer metadata stamped with tenant_id', stripeCustomerId };
}
