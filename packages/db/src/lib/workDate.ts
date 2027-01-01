import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { tenantDb } from './tenantDb';

// LEVERAGE: pattern iana-zone-catalog — lenient read-path zone check; storable-zone validation lives in @alga-psa/core/timeZones (validateStorableTimeZone)
export function normalizeIanaTimeZone(timeZone: string | null | undefined): string {
  return validZoneOrNull(timeZone) ?? 'UTC';
}

export function toTemporalInstant(value: string | Date): Temporal.Instant {
  if (value instanceof Date) {
    if (isNaN(value.getTime())) {
      throw new Error('Invalid Date value');
    }
    return Temporal.Instant.from(value.toISOString());
  }

  try {
    return Temporal.Instant.from(value);
  } catch {
    const jsDate = new Date(value);
    if (isNaN(jsDate.getTime())) {
      throw new Error(`Invalid date value: ${value}`);
    }
    return Temporal.Instant.from(jsDate.toISOString());
  }
}

export function computeWorkDateFields(startTime: string | Date, timeZone: string | null | undefined): {
  work_date: string;
  work_timezone: string;
} {
  const tz = normalizeIanaTimeZone(timeZone);
  const instant = toTemporalInstant(startTime);
  return {
    work_timezone: tz,
    work_date: instant.toZonedDateTimeISO(tz).toPlainDate().toString(),
  };
}

/**
 * Convert an instant to the calendar date in the given IANA zone.
 * Pure; null/empty/invalid zones fall back to UTC and never throw.
 */
export function localDateForInstant(
  instant: Temporal.Instant | Date,
  timeZone: string | null | undefined
): Temporal.PlainDate {
  return toTemporalInstant(instant instanceof Date ? instant : instant.toString())
    .toZonedDateTimeISO(normalizeIanaTimeZone(timeZone))
    .toPlainDate();
}

/**
 * Truncate an instant down to the minute (drop seconds and milliseconds).
 *
 * Time entries are authored and displayed at minute granularity (HH:MM pickers,
 * whole-minute durations), but several write paths stamp real wall-clock instants —
 * most notably the start/stop timer — leaving stray seconds behind. When start and
 * end land on different seconds, a genuine 29m29s span renders as a clean
 * 10:30–11:00 yet rounds to 29: the "off by one minute" duration bug. Normalizing on
 * write keeps the stored instant consistent with what the UI shows. Seconds are
 * timezone invariant, so flooring the epoch to the minute is unambiguous across zones.
 */
export function truncateToMinute(value: string | Date): Date {
  const epochMs = toTemporalInstant(value).epochMilliseconds;
  return new Date(Math.floor(epochMs / 60000) * 60000);
}

/**
 * Return the given zone if it is a valid IANA zone, otherwise null.
 * Blank, whitespace-only and non-string values count as unset.
 */
function validZoneOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    Temporal.TimeZone.from(trimmed);
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * The zone this user works in: profile zone -> tenant default zone -> UTC.
 * Used for both the time-entry display zone and the stored work_date/work_timezone,
 * so the two always agree. Delegates to resolveEffectiveTimeZone.
 */
export async function resolveUserTimeZone(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  userId: string
): Promise<string> {
  return resolveEffectiveTimeZone(knexOrTrx, tenant, userId);
}

function extractTimeZoneFromSettings(rawSettings: unknown): unknown {
  let settings: unknown = rawSettings;
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return null;
    }
  }
  return (settings as { timezone?: unknown } | null | undefined)?.timezone;
}

/**
 * Resolve the effective timezone for a user within a tenant.
 * Resolution chain: user timezone -> tenant timezone -> UTC.
 * A blank or invalid zone at either level falls through to the next level.
 */
export async function resolveEffectiveTimeZone(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string,
  userId?: string | null
): Promise<string> {
  const db = tenantDb(knexOrTrx, tenant);

  if (userId) {
    // One statement for both levels: time-entry writes resolve the zone on the hot path,
    // so a user without a profile zone must not cost a second round trip.
    const query = db.table('users as u')
      .where('u.user_id', userId)
      .select('u.timezone as user_timezone', knexOrTrx.raw("ts.settings ->> 'timezone' as tenant_timezone"));
    db.tenantJoin(query, 'tenant_settings as ts', 'ts.tenant', 'u.tenant', { type: 'left', tenantPredicate: 'literal' });
    const row = await query.first();
    if (row) {
      return validZoneOrNull(row.user_timezone) ?? validZoneOrNull(row.tenant_timezone) ?? 'UTC';
    }
    // Unknown user: still honour the tenant default.
  }

  const settingsRow = await db.table('tenant_settings')
    .select('settings')
    .first();
  return validZoneOrNull(extractTimeZoneFromSettings(settingsRow?.settings)) ?? 'UTC';
}

/**
 * Today's calendar date in the tenant's effective (billing) timezone.
 * Tenant basis only (no user), so invoice dates never depend on who triggers them.
 * Falls back to UTC when the tenant has no saved timezone. Intentionally uncached.
 */
export async function resolveTenantToday(
  knexOrTrx: Knex | Knex.Transaction,
  tenant: string
): Promise<Temporal.PlainDate> {
  const timeZone = await resolveEffectiveTimeZone(knexOrTrx, tenant);
  return localDateForInstant(Temporal.Now.instant(), timeZone);
}
