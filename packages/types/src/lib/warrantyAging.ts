/**
 * Warranty aging buckets — the one definition both portals group by.
 *
 * The MSP hub report (packages/reporting assetReportActions) and the client
 * portal report (packages/client-portal client-reports) answer the same
 * question about the same column, `assets.warranty_end_date`, so the boundaries
 * live here rather than being written twice. A plain module on purpose: a
 * `'use server'` file may export only async functions, so neither action could
 * own the tier constant the hub entry has to agree with.
 *
 * Boundaries are counted in whole calendar days and are inclusive on the upper
 * edge: a warranty ending exactly 30 days from today is in `d30`, one ending in
 * 31 days is in `d60`. A warranty whose end date has passed is `expired`; one
 * ending today has not — the same reading `classifyWarrantyEnd` uses on the
 * asset screens, so the two agree on where the edge falls.
 *
 * `warranty_end_date` is a timestamptz written at UTC midnight, so a `Date`
 * handed over by pg is read through its UTC calendar parts — the repo's
 * utc-calendar-date pattern. Reading local parts would move a device a day on
 * every host west of Greenwich.
 *
 * Which day counts as "today" is the one thing these reports and the asset
 * screens do not share: the reports measure from the UTC calendar day, while
 * `classifyWarrantyEnd` measures from `getCurrentDateInUserTimeZone()`. For a
 * tenant far from UTC, a device on the last day of its cover can therefore read
 * `expired` on a report and "expiring" on its asset page, and the report's
 * stated "as of" date can be the viewer's yesterday or tomorrow. The report
 * prints the date it measured from so the reading is at least self-describing.
 */

import type { TenantTier } from '../constants/tenantTiers';
import { normalizeDateOnly } from './dateOnly';

export type WarrantyAgingBucket = 'expired' | 'd30' | 'd60' | 'd90' | 'y1' | 'm18' | 'later';

/** Display order, soonest first; `later` closes the list. */
export const WARRANTY_AGING_BUCKETS: readonly WarrantyAgingBucket[] = [
  'expired',
  'd30',
  'd60',
  'd90',
  'y1',
  'm18',
  'later',
] as const;

/**
 * Upper edge of each bounded bucket, in whole days from today. 1 year is 365
 * days and 18 months is 548 (365 + 183), so the buckets never move with the
 * month a report is run in.
 */
export const WARRANTY_AGING_BUCKET_MAX_DAYS: Readonly<Record<Exclude<WarrantyAgingBucket, 'expired' | 'later'>, number>> = {
  d30: 30,
  d60: 60,
  d90: 90,
  y1: 365,
  m18: 548,
} as const;

/**
 * The tier the warranty aging report needs. Imported by both the MSP hub entry
 * (`minimumTier`) and the action that enforces it, so the card a tenant sees
 * and the refusal the server gives can never drift apart.
 *
 * `pro`, not the `solo` the older hub entries carry: solo is retired plumbing
 * nothing is sold on, so the paid floor for a new gate is the lowest tier that
 * is actually sold. Behaviour is the same for every tenant today — no tenant
 * sits on `plan='solo'`, and `essentials` is refused either way.
 */
export const WARRANTY_AGING_MINIMUM_TIER: TenantTier = 'pro';

const MS_PER_DAY = 86_400_000;

/**
 * `YYYY-MM-DD` for a warranty bound: a `Date` through its UTC parts (pg hands
 * back UTC midnight), a string through its leading calendar date. Null for
 * anything unusable.
 */
export function warrantyCalendarDate(value: unknown): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return normalizeDateOnly(value.trim());
  } catch {
    return null;
  }
}

/** Whole days from `now` to `expiry`, both read as calendar dates (no clock, no zone drift). */
export function warrantyDaysUntil(expiry: string | Date, now: string | Date): number | null {
  const end = warrantyCalendarDate(expiry);
  const today = warrantyCalendarDate(now);
  if (!end || !today) return null;
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / MS_PER_DAY);
}

/**
 * The bucket a warranty end date falls in, relative to `now`. Null for a
 * missing or unparseable date: a device with no warranty on file is not
 * "expiring later", it is simply not in this report.
 */
export function bucketFor(expiry: string | Date | null | undefined, now: string | Date): WarrantyAgingBucket | null {
  if (expiry === null || expiry === undefined) return null;
  const days = warrantyDaysUntil(expiry, now);
  if (days === null) return null;
  if (days < 0) return 'expired';
  for (const bucket of ['d30', 'd60', 'd90', 'y1', 'm18'] as const) {
    if (days <= WARRANTY_AGING_BUCKET_MAX_DAYS[bucket]) return bucket;
  }
  return 'later';
}
