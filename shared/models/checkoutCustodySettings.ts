import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Tenant setting "strict custody" for MSP-owned checkouts (plan
 * 2026-11-09-asset-checkout-parity, PRD A11). Stored at
 * `tenant_settings.settings.assets.checkouts.strictCustody`; off by default.
 *
 * - Off: a user may check an MSP-owned item out to themselves (it opens directly)
 *   and may check in or transfer a checkout they hold.
 * - On: a self check-out of an MSP-owned item is recorded as `requested`, and the
 *   holder cannot check in or transfer what they hold. They record a check-in
 *   request instead, and another user with `asset_checkout:approve` completes it.
 *
 * Approver rules (approver differs from requester, approve permission required,
 * nobody approves or accepts a checkout they hold) apply whatever this says.
 */
export interface CheckoutCustodySettings {
  strictCustody: boolean;
}

function normalizeSettings(rawSettings: unknown): Record<string, any> {
  if (!rawSettings) return {};
  if (typeof rawSettings === 'string') {
    try {
      return JSON.parse(rawSettings);
    } catch {
      return {};
    }
  }
  if (typeof rawSettings === 'object') return rawSettings as Record<string, any>;
  return {};
}

export async function getCheckoutCustodySettings(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
): Promise<CheckoutCustodySettings> {
  const row = await tenantDb(knexOrTrx, tenant)
    .table('tenant_settings')
    .select('settings')
    .first<{ settings?: unknown }>();
  const settings = normalizeSettings(row?.settings);
  return { strictCustody: settings.assets?.checkouts?.strictCustody === true };
}

export async function isStrictCustodyEnabled(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
): Promise<boolean> {
  return (await getCheckoutCustodySettings(knexOrTrx, tenant)).strictCustody;
}

export async function setCheckoutStrictCustody(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  strictCustody: boolean,
): Promise<CheckoutCustodySettings> {
  const row = await tenantDb(knexOrTrx, tenant)
    .table('tenant_settings')
    .select('settings')
    .first<{ settings?: unknown }>();
  const current = normalizeSettings(row?.settings);
  const updated = {
    ...current,
    assets: {
      ...(current.assets ?? {}),
      checkouts: {
        ...(current.assets?.checkouts ?? {}),
        strictCustody: strictCustody === true,
      },
    },
  };

  await tenantDb(knexOrTrx, tenant)
    .table('tenant_settings')
    .insert({
      tenant,
      settings: JSON.stringify(updated),
      updated_at: knexOrTrx.fn.now(),
    })
    .onConflict('tenant')
    .merge({
      settings: JSON.stringify(updated),
      updated_at: new Date().toISOString(),
    });

  return { strictCustody: strictCustody === true };
}
