import { randomUUID } from 'node:crypto';
import type Stripe from 'stripe';
import type { Knex } from 'knex';
import { mergeStripeConfiguration } from './stripeTenantConfig';
import { getConnection, tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import logger from '@alga-psa/core/logger';
import type { IPaymentProviderConfig } from 'server/src/interfaces/payment.interfaces';
import { verifyStripeTenantConfiguration } from './stripeTenantAccount';

/**
 * Events we subscribe to for invoice payment processing and saved-card auto-pay.
 * These are automatically configured when connecting Stripe.
 */
export const STRIPE_WEBHOOK_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  'checkout.session.completed',
  'checkout.session.expired',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
  'setup_intent.succeeded',
  'setup_intent.setup_failed',
  'payment_method.detached',
  'payment_method.updated',
  'payment_method.automatically_updated',
];

export function stripeConfigQuery(knex: Knex, tenant: string) {
  return tenantDb(knex, tenant).table<IPaymentProviderConfig>('payment_provider_configs')
    .where({ provider_type: 'stripe' });
}

export async function bindLegacyStripeWebhookConfig(knex: Knex, tenant: string): Promise<void> {
  const config = await stripeConfigQuery(knex, tenant).where({ is_enabled: true }).first();
  if (config && (!config.configuration?.stripe_account_id || !config.configuration?.stripe_credential_fingerprint)) {
    await verifyStripeTenantConfiguration(knex, tenant, config);
  }
}

export async function verifyStripeWebhookConfig(knex: Knex, tenant: string, config: IPaymentProviderConfig | undefined) {
  if (!config?.configuration?.stripe_account_id || !config.configuration.stripe_credential_fingerprint) {
    throw new Error('Stripe webhook management requires a verified account binding');
  }
  return verifyStripeTenantConfiguration(knex, tenant, config);
}

export async function deleteStripeWebhookEndpoint(stripe: Stripe, endpointId: unknown): Promise<void> {
  if (typeof endpointId !== 'string' || !endpointId) return;
  try {
    await stripe.webhookEndpoints.del(endpointId);
  } catch {
    logger.warn('[StripeWebhook] Could not remove an obsolete webhook endpoint');
  }
}

/** Stage a new endpoint and secret. The caller publishes both together on its locked config row. */
export async function stageStripeWebhook(tenant: string, stripe: Stripe, url: string) {
  const secrets = await getSecretProviderInstance();
  const name = `stripe_payment_webhook_secret_${randomUUID()}`;
  const endpoint = await stripe.webhookEndpoints.create({
    url,
    enabled_events: STRIPE_WEBHOOK_EVENTS,
    description: `AlgaPSA payment webhook for tenant ${tenant}`,
    metadata: { tenant_id: tenant, created_by: 'alga-psa' },
  });
  const discard = async () => {
    await deleteStripeWebhookEndpoint(stripe, endpoint.id);
    await secrets.deleteTenantSecret(tenant, name).catch(() => undefined);
  };
  try {
    if (!endpoint.secret) throw new Error('Stripe did not return a webhook signing secret');
    await secrets.setTenantSecret(tenant, name, endpoint.secret);
  } catch {
    await discard();
    throw new Error('Could not stage Stripe webhook signing secret');
  }
  return {
    discard,
    path: `tenant/${tenant}/${name}`,
    configuration: { webhook_endpoint_id: endpoint.id, webhook_events: STRIPE_WEBHOOK_EVENTS },
  };
}

/** Update only the endpoint selected by the locked, verified tenant configuration. */
export async function reconcileStripeWebhookEvents(tenant: string): Promise<boolean> {
  const knex = await getConnection(tenant);
  await bindLegacyStripeWebhookConfig(knex, tenant);
  return knex.transaction(async (trx) => {
    const config = await stripeConfigQuery(trx, tenant).where({ is_enabled: true }).forUpdate().first();
    const endpointId = config?.configuration?.webhook_endpoint_id;
    if (!config || typeof endpointId !== 'string' || !endpointId) return false;
    const { stripe } = await verifyStripeWebhookConfig(trx, tenant, config);
    const endpoint = await stripe.webhookEndpoints.update(endpointId, { enabled_events: STRIPE_WEBHOOK_EVENTS });
    await mergeStripeConfiguration(trx, tenant, config.config_id, { webhook_events: endpoint.enabled_events });
    return true;
  });
}
