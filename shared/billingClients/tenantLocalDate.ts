import type { Knex } from 'knex';
import { resolveEffectiveTimeZone, resolveTenantToday } from '@alga-psa/db';
import { toLocalDateInTimeZone } from './clientContractStatus';

/**
 * Tenant IANA timezone from `tenant_settings.settings.timezone`, or null when unset/unreadable.
 * Delegates to `@alga-psa/db`'s `resolveEffectiveTimeZone` so there is one tenant timezone loader.
 */
export async function loadTenantTimeZone(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<string | null> {
  try {
    const timeZone = await resolveEffectiveTimeZone(conn, tenant);
    return timeZone === 'UTC' ? null : timeZone;
  } catch {
    return null;
  }
}

/**
 * Today's calendar date (YYYY-MM-DD) in the tenant's timezone. When the tenant has no timezone
 * configured the UTC date is used (documented fallback).
 * Thin wrapper over `@alga-psa/db`'s `resolveTenantToday`.
 */
export async function getTenantLocalToday(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<string> {
  try {
    return (await resolveTenantToday(conn, tenant)).toString();
  } catch {
    return toLocalDateInTimeZone(new Date(), null);
  }
}
