import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { normalizeCheckoutTimezone } from './checkoutOverdue';

/**
 * The tenant timezone that decides when a date-only checkout becomes overdue: `tenant_settings.settings.timezone`,
 * else UTC. The `asset.checkin_due` date source and the Run dialog's asset options resolve it through this same function, so the read models, the dashboard and
 * the trigger agree on which calendar day a checkout is due.
 */
export async function resolveCheckoutTimezone(knex: Knex | Knex.Transaction, tenant: string): Promise<string> {
  const row = await tenantDb(knex, tenant).table('tenant_settings').select('settings').first();
  const settings = row?.settings;
  const configured = settings && typeof settings === 'object' ? (settings as Record<string, unknown>).timezone : undefined;
  return normalizeCheckoutTimezone(typeof configured === 'string' ? configured : null);
}
