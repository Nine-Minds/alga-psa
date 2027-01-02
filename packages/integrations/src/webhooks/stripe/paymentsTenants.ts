import { getAdminConnection } from '@alga-psa/db/admin';
import { tenantDb } from '@alga-psa/db';
import { stripeWebhookSecretName } from '@alga-psa/types';

/**
 * Tenant discovery for the Stripe payments webhook. The webhook has no session,
 * so it reads payment_provider_configs across tenants with an explicit,
 * documented unscoped query (same pattern as the license-order handler).
 */
const DISCOVERY_SCOPE = '__stripe_payment_webhook_tenant_discovery__';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isTenantIdShape(value: string): boolean {
  return UUID_RE.test(value);
}

/** An enabled Stripe connection and the signing secret its config currently publishes. */
export interface TenantWebhookConnection {
  tenantId: string;
  secretName?: string;
}

type ConfigRow = { tenant: string; webhook_secret_vault_path: string | null };

const toConnection = (row: ConfigRow): TenantWebhookConnection => ({
  tenantId: row.tenant,
  secretName: stripeWebhookSecretName(row),
});

/** Every enabled Stripe connection. */
export async function listEnabledStripeConnections(): Promise<TenantWebhookConnection[]> {
  const knex = await getAdminConnection();
  const rows = await tenantDb(knex, DISCOVERY_SCOPE)
    .unscoped('payment_provider_configs', 'enumerate enabled Stripe tenants for webhook signature selection')
    .where({ provider_type: 'stripe', is_enabled: true })
    .select('tenant', 'webhook_secret_vault_path');
  return (rows as ConfigRow[]).map(toConnection);
}

/** The tenant's enabled Stripe connection, or null when it has none. */
export async function findEnabledStripeConnection(tenantId: string): Promise<TenantWebhookConnection | null> {
  if (!isTenantIdShape(tenantId)) return null;
  const knex = await getAdminConnection();
  const row = await tenantDb(knex, DISCOVERY_SCOPE)
    .unscoped('payment_provider_configs', 'check tenant has enabled Stripe config for per-tenant webhook route')
    .where({ provider_type: 'stripe', is_enabled: true, tenant: tenantId })
    .first('tenant', 'webhook_secret_vault_path');
  return row ? toConnection(row as ConfigRow) : null;
}
