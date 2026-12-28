'use server';

import { withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import {
  bucketFor,
  WARRANTY_AGING_BUCKETS,
  warrantyCalendarDate,
  warrantyDaysUntil,
  type WarrantyAgingBucket,
} from '@alga-psa/types';
import { assertReportAccess } from '../catalog/assertReportAccess';
import { clientScopedTenantDb } from '../lib/reports/clientScope';
import {
  clientOutOfScopeError,
  reportingActionErrorFrom,
  type ReportingActionError,
} from './report-actions/reportingActionErrors';

/**
 * Warranty aging across the workspace's managed devices.
 *
 * The same question the client portal's warranty report answers for one client,
 * so both read `assets.warranty_end_date` and group it through the one bucket
 * spec in @alga-psa/types (`warrantyAging`). Deliberately NOT the inventory
 * `expiringWarrantyReport`: that one answers about `stock_units` — the shop's
 * own serialized stock — which is a different set of serial numbers.
 *
 * Access is the catalog entry and nothing else (`assertReportAccess`): internal
 * users only, the product, the plan floor the hub card advertises, and both
 * catalogued permissions — `reports:read` like every other hub report plus
 * `asset:read` because every row is a device. On top of that comes the caller's
 * client scope: a client-restricted internal user sees their clients' devices
 * and no others, and asking about a client outside that scope is refused rather
 * than answered with an empty report.
 */

/** How many devices the table carries; the bucket counts always cover them all. */
const WARRANTY_ROW_LIMIT = 500;

export interface WarrantyAgingAssetRow {
  assetId: string;
  name: string;
  assetType: string | null;
  serialNumber: string | null;
  assetTag: string | null;
  status: string | null;
  clientId: string;
  clientName: string | null;
  /** The device's location name, or its free-text location when it has no location record. */
  location: string | null;
  /** `YYYY-MM-DD`. */
  warrantyEndDate: string;
  /** Negative once the warranty has run out. */
  daysRemaining: number;
  bucket: WarrantyAgingBucket;
}

export interface WarrantyAgingBucketCount {
  bucket: WarrantyAgingBucket;
  count: number;
}

export interface WarrantyAgingReport {
  /** The calendar day (UTC) the buckets were measured from. */
  asOf: string;
  summary: {
    /** Devices carrying a warranty end date at all. */
    withWarranty: number;
    expired: number;
    /** Expired plus everything inside 90 days — the "act now" number. */
    within90Days: number;
    clients: number;
  };
  buckets: WarrantyAgingBucketCount[];
  rows: WarrantyAgingAssetRow[];
  /** True when more devices matched than `rows` carries. */
  truncated: boolean;
}

export interface WarrantyAgingReportInput {
  /** Narrow to one client; omitted reports on every client in the caller's scope. */
  clientId?: string;
}

export const getWarrantyAgingReport = withAuth(
  async (
    user,
    { tenant },
    input: WarrantyAgingReportInput = {},
  ): Promise<WarrantyAgingReport | ReportingActionError> => {
    try {
      const { knex } = await createTenantKnex();
      // Internal-only (the client portal has its own warranty report, scoped to
      // the signed-in contact's own client), the product, the plan floor and
      // both catalogued permissions, from the one entry the hub card renders.
      const report = await assertReportAccess(user, tenant, 'warranty-aging', knex);

      if (input.clientId) {
        const outOfScope = await clientOutOfScopeError(knex, tenant, user, input.clientId);
        if (outOfScope) return outOfScope;
      }

      const scopedDb = await clientScopedTenantDb(knex, tenant, user, {
        reportId: 'assets.warrantyAging',
        dataResources: report.dataResources ?? {},
      });
      const asOf = warrantyCalendarDate(new Date()) as string;

      const baseQuery = () => {
        // Root is `assets`, which the manifest keys by client_id, so the scope
        // layer narrows every one of these queries to the caller's clients.
        const query = scopedDb.table('assets as a').whereNotNull('a.warranty_end_date');
        if (input.clientId) query.where('a.client_id', input.clientId);
        return query;
      };

      const rowQuery = baseQuery();
      scopedDb.tenantJoin(rowQuery, 'clients as c', 'a.client_id', 'c.client_id', { type: 'left' });
      scopedDb.tenantJoin(rowQuery, 'client_locations as l', 'a.location_id', 'l.location_id', { type: 'left' });

      const [rows, dateCounts, clientRows] = await Promise.all([
        rowQuery
          .orderBy('a.warranty_end_date', 'asc')
          .limit(WARRANTY_ROW_LIMIT + 1)
          .select(
            'a.asset_id',
            'a.name',
            'a.asset_type',
            'a.serial_number',
            'a.asset_tag',
            'a.status',
            'a.client_id',
            'a.location',
            'a.warranty_end_date',
            'c.client_name',
            'l.location_name',
          ),
        // Counted over every matching device, not just the page: a bucket total
        // that moved with the row limit would be worse than no total at all.
        // Grouped by the date itself rather than bucketed in SQL, so the one
        // bucket spec in @alga-psa/types stays the only definition — a fleet
        // has far fewer distinct warranty dates than devices.
        baseQuery()
          .groupBy('a.warranty_end_date')
          .select<Array<{ warranty_end_date: unknown; count: string }>>('a.warranty_end_date')
          .count('* as count'),
        baseQuery().distinct<Array<{ client_id: string }>>('a.client_id'),
      ]);

      const bucketCounts = new Map<WarrantyAgingBucket, number>(
        WARRANTY_AGING_BUCKETS.map((bucket) => [bucket, 0]),
      );
      let withWarranty = 0;
      for (const row of dateCounts) {
        const bucket = bucketFor(warrantyCalendarDate(row.warranty_end_date), asOf);
        if (!bucket) continue;
        const count = Number(row.count ?? 0) || 0;
        bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + count);
        withWarranty += count;
      }

      const reportRows: WarrantyAgingAssetRow[] = rows
        .slice(0, WARRANTY_ROW_LIMIT)
        .flatMap((row: Record<string, unknown>) => {
          const warrantyEndDate = warrantyCalendarDate(row.warranty_end_date);
          const bucket = bucketFor(warrantyEndDate, asOf);
          if (!warrantyEndDate || !bucket) return [];
          return [{
            assetId: String(row.asset_id),
            name: String(row.name ?? ''),
            assetType: (row.asset_type as string | null) ?? null,
            serialNumber: (row.serial_number as string | null) ?? null,
            assetTag: (row.asset_tag as string | null) ?? null,
            status: (row.status as string | null) ?? null,
            clientId: String(row.client_id),
            clientName: (row.client_name as string | null) ?? null,
            location: (row.location_name as string | null) ?? (row.location as string | null) ?? null,
            warrantyEndDate,
            daysRemaining: warrantyDaysUntil(warrantyEndDate, asOf) ?? 0,
            bucket,
          }];
        });

      const expired = bucketCounts.get('expired') ?? 0;
      const within90Days = expired
        + (bucketCounts.get('d30') ?? 0)
        + (bucketCounts.get('d60') ?? 0)
        + (bucketCounts.get('d90') ?? 0);

      return {
        asOf,
        summary: {
          withWarranty,
          expired,
          within90Days,
          clients: clientRows.length,
        },
        buckets: WARRANTY_AGING_BUCKETS.map((bucket) => ({ bucket, count: bucketCounts.get(bucket) ?? 0 })),
        rows: reportRows,
        truncated: rows.length > WARRANTY_ROW_LIMIT,
      };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);
