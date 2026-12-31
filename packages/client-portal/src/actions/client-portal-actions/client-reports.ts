'use server';

/**
 * The client portal's two fixed reports: warranty expiry, and the result of a
 * site audit the MSP has shared.
 *
 * Three things are true of every action here, and they are the point of the
 * file:
 *
 * 1. No action takes a client id. The client is always the one resolved from
 *    the signed-in user's contact, through the same gate the portal's device
 *    list uses (`resolveAssetVisibility` in ./portalAssetScope), which also
 *    refuses an internal user and a user with no contact. There is no parameter
 *    with which to ask about another client.
 * 2. Each report is off until the MSP turns it on: `warranty_report:read` /
 *    `audit_report:read` are client-scoped permissions the catalog grants to no
 *    role, so the MSP enables a report per portal role. The portal's Reports
 *    switch and the report's own switch can take it away from every role.
 * 3. Payloads are allow-lists. Devices carry the portal asset columns and
 *    nothing else — no purchase cost, supplier, order number or billing
 *    profile — and an audit carries its location, dates, status and counts, but
 *    never the auditor's notes or who walked the site.
 */

import { Knex } from 'knex';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { hasPermission, withAuth, type AuthContext } from '@alga-psa/auth';
import { tenantDb } from '@alga-psa/db';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  bucketFor,
  WARRANTY_AGING_BUCKETS,
  warrantyCalendarDate,
  warrantyDaysUntil,
  type AssetAuditItemResult,
  type AssetAuditStatus,
  type IUserWithRoles,
  type WarrantyAgingBucket,
} from '@alga-psa/types';
import {
  PORTAL_ASSET_COLUMNS,
  resolveAssetVisibility,
  scopedAssets,
  tenantScopedTable,
  type ContactVisibilityContext,
} from './portalAssetScope';
import { clientPortalActionErrorFrom, type ClientPortalActionError } from './clientPortalActionErrors';
import { clientPortalReportEnabled } from '../../lib/clientPortalFeatureSettings';
import { getClientPortalFeatureSettingsForTenant } from '../../lib/clientPortalFeatureSettingsDb';

const DEFAULT_AUDIT_LIMIT = 25;
const MAX_AUDIT_LIMIT = 100;
/**
 * Device rows the warranty report carries, matching the MSP twin's cap. The
 * group counts are aggregated over every matching device regardless, so a
 * large fleet reads a truthful total with a bounded payload — the portal device
 * list makes the same split between its per-type counts and its page.
 */
const WARRANTY_ROW_LIMIT = 500;

/**
 * Device rows one shared audit carries, for the same reason: a walk of a large
 * site is thousands of items, and the detail renders each one twice (screen and
 * print region). The stored counts are shown whole either way.
 *
 * Which rows survive the cap is deliberate rather than whatever the planner
 * returns: the missing devices are why anyone opens this report, so they are
 * ordered first, then the unexpected ones, and only the already-accounted-for
 * present rows are dropped.
 */
const AUDIT_ITEM_LIMIT = 500;

/** A device as a portal report shows it. Deliberately no financial columns. */
export interface ClientReportDeviceRow {
  asset_id: string;
  name: string;
  asset_type: string | null;
  serial_number: string | null;
  asset_tag: string | null;
  status: string | null;
  /** The location record's name, falling back to the device's free-text location. */
  location: string | null;
}

export interface ClientWarrantyReportRow extends ClientReportDeviceRow {
  /** `YYYY-MM-DD`. */
  warranty_end_date: string;
  /** Negative once the warranty has run out. */
  days_remaining: number;
  bucket: WarrantyAgingBucket;
}

export interface ClientWarrantyReportBucket {
  bucket: WarrantyAgingBucket;
  count: number;
  rows: ClientWarrantyReportRow[];
}

export interface ClientWarrantyReportData {
  /** The calendar day (UTC) the time-remaining groups were measured from. */
  as_of: string;
  /** Devices carrying a warranty end date. */
  total: number;
  /** Devices with no warranty date on file, which no group can describe. */
  without_warranty: number;
  /** Every group, in soonest-first order, including the empty ones. */
  buckets: ClientWarrantyReportBucket[];
  /** True when more devices carry a warranty date than the groups list rows for. */
  truncated: boolean;
}

export interface ClientSharedAuditSummary {
  audit_id: string;
  location: string | null;
  started_at: string;
  completed_at: string | null;
  shared_at: string;
  expected_count: number;
  present_count: number;
  missing_count: number;
  unexpected_count: number;
}

export interface ClientSharedAuditItem {
  /** `null` for a device that is not part of the client's own inventory. */
  asset_id: string | null;
  result: Extract<AssetAuditItemResult, 'present' | 'missing' | 'unexpected'>;
  device: ClientReportDeviceRow | null;
}

export interface ClientSharedAuditDetail extends ClientSharedAuditSummary {
  present: ClientSharedAuditItem[];
  missing: ClientSharedAuditItem[];
  unexpected: ClientSharedAuditItem[];
  /**
   * True when the walk held more devices than the lists carry. The counts on
   * the summary still describe the whole audit; missing and unexpected devices
   * are listed before present ones, so a capped report keeps the rows that
   * matter.
   */
  truncated: boolean;
}

export interface ListClientSharedAuditsParams {
  page?: number;
  limit?: number;
}

export interface ListClientSharedAuditsResponse {
  audits: ClientSharedAuditSummary[];
  total: number;
  page: number;
  limit: number;
  /**
   * True when this contact's asset visibility is narrower than their client, so
   * `audits` is empty by policy rather than because nothing has been shared.
   * Carries no detail about what exists — only which sentence the empty state
   * should show, so the reader is not told to go chase their provider.
   */
  restrictedByAssetScope: boolean;
}

/**
 * The report's own permission, on top of the portal asset gate. Each report is
 * a separate resource so the MSP can share warranty expiry without sharing site
 * audits, and neither is granted to any role by default.
 */
async function requireWarrantyReport(
  knex: Knex,
  user: IUserWithRoles,
  tenant: string,
): Promise<ClientPortalActionError | null> {
  if (
    await hasPermission(user, 'warranty_report', 'read')
    && clientPortalReportEnabled(await getClientPortalFeatureSettingsForTenant(knex, tenant), 'warrantyReportEnabled')
  ) return null;
  return permissionError(
    'Permission denied: The warranty report is not enabled for your account',
    'client-portal:errors.access.warrantyReport',
  );
}

async function requireAuditReport(
  knex: Knex,
  user: IUserWithRoles,
  tenant: string,
): Promise<ClientPortalActionError | null> {
  if (
    await hasPermission(user, 'audit_report', 'read')
    && clientPortalReportEnabled(await getClientPortalFeatureSettingsForTenant(knex, tenant), 'auditReportEnabled')
  ) return null;
  return permissionError(
    'Permission denied: The site audit report is not enabled for your account',
    'client-portal:errors.access.auditReport',
  );
}

/**
 * Portal-visible devices with their location name. Starts from `scopedAssets`,
 * so the client restriction and the contact's asset scope are already on the
 * query; the join only names the location the device sits at.
 */
function portalDeviceQuery(
  trx: Knex.Transaction,
  tenant: string,
  visibility: ContactVisibilityContext,
): Knex.QueryBuilder {
  const query = scopedAssets(trx, tenant, visibility);
  tenantDb(trx, tenant).tenantJoin(
    query,
    'client_locations',
    'assets.location_id',
    'client_locations.location_id',
    { type: 'left' },
  );
  return query.select(...PORTAL_ASSET_COLUMNS, 'client_locations.location_name');
}

function toDeviceRow(row: Record<string, unknown>): ClientReportDeviceRow {
  return {
    asset_id: String(row.asset_id),
    name: String(row.name ?? ''),
    asset_type: (row.asset_type as string | null) ?? null,
    serial_number: (row.serial_number as string | null) ?? null,
    asset_tag: (row.asset_tag as string | null) ?? null,
    status: (row.status as string | null) ?? null,
    location: (row.location_name as string | null) ?? (row.location as string | null) ?? null,
  };
}

/**
 * Site audits of the viewer's own client that the MSP has shared.
 *
 * `portal_shared_at is not null` is evaluated here, on every read, so taking a
 * run back off the portal takes effect on the next page load — nothing is
 * copied anywhere. Only completed runs qualify: an open walk has unmarked
 * devices that would read as missing.
 */
function sharedAuditQuery(
  trx: Knex.Transaction,
  tenant: string,
  visibility: ContactVisibilityContext,
): Knex.QueryBuilder {
  return tenantScopedTable(trx, 'asset_audits', tenant)
    .where('asset_audits.client_id', visibility.clientId)
    .where('asset_audits.status', 'completed' satisfies AssetAuditStatus)
    .whereNotNull('asset_audits.portal_shared_at');
}

/**
 * A site audit is a statement about everything that should be at a site, so a
 * contact whose visibility group narrows them to their own devices is shown no
 * audits at all rather than a filtered one: present/missing counts computed
 * over part of a site would misreport it. Client admins and contacts in no
 * group always have client-wide asset scope, so the intended audience is
 * unaffected.
 */
function mayReadAudits(visibility: ContactVisibilityContext): boolean {
  return visibility.effectiveAssetScope === 'client';
}

function auditSummary(row: Record<string, unknown>): ClientSharedAuditSummary {
  const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : (value as string));
  return {
    audit_id: String(row.audit_id),
    location: (row.location_name as string | null) ?? null,
    started_at: iso(row.started_at),
    completed_at: row.completed_at ? iso(row.completed_at) : null,
    shared_at: iso(row.portal_shared_at),
    expected_count: Number(row.expected_count ?? 0),
    present_count: Number(row.present_count ?? 0),
    missing_count: Number(row.missing_count ?? 0),
    unexpected_count: Number(row.unexpected_count ?? 0),
  };
}

/**
 * Every action below awaits its transaction rather than returning the promise:
 * a `return promise` inside `try` escapes the `catch`, so a refusal thrown by
 * the portal gate would reach the browser as a thrown error — which Next masks
 * in production — instead of the catalogued refusal the UI shows.
 */

/**
 * The client's own devices grouped by the warranty cover they have left:
 * expired, 30 / 60 / 90 days, 1 year, 18 months, later. Grouped through the one
 * shared bucket spec, so a device sits in the same group here as in the MSP's
 * own warranty aging report.
 */
export const getClientWarrantyReport = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
): Promise<ClientWarrantyReportData | ClientPortalActionError> => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await requireWarrantyReport(knex, user, tenant);
    if (refused) return refused;
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const visibility = await resolveAssetVisibility(trx, user, tenant);

      const [rows, dateCounts, withoutWarrantyRow] = await Promise.all([
        portalDeviceQuery(trx, tenant, visibility)
          .whereNotNull('assets.warranty_end_date')
          .orderBy('assets.warranty_end_date', 'asc')
          .limit(WARRANTY_ROW_LIMIT + 1),
        // Counted over every device the contact may see, not just the rows
        // listed: a group total that moved with the row cap would be worse than
        // no total. Grouped by the date itself rather than bucketed in SQL, so
        // the shared bucket spec stays the only definition of a boundary.
        scopedAssets(trx, tenant, visibility)
          .whereNotNull('assets.warranty_end_date')
          .groupBy('assets.warranty_end_date')
          .select<Array<{ warranty_end_date: unknown; count: string }>>('assets.warranty_end_date')
          .count('* as count'),
        scopedAssets(trx, tenant, visibility)
          .whereNull('assets.warranty_end_date')
          .count<{ count: string }>('assets.asset_id as count')
          .first(),
      ]);

      const asOf = warrantyCalendarDate(new Date()) as string;
      const grouped = new Map<WarrantyAgingBucket, ClientWarrantyReportRow[]>(
        WARRANTY_AGING_BUCKETS.map((bucket) => [bucket, []]),
      );
      for (const row of (rows as Array<Record<string, unknown>>).slice(0, WARRANTY_ROW_LIMIT)) {
        const warrantyEndDate = warrantyCalendarDate(row.warranty_end_date);
        const bucket = bucketFor(warrantyEndDate, asOf);
        if (!warrantyEndDate || !bucket) continue;
        grouped.get(bucket)!.push({
          ...toDeviceRow(row),
          warranty_end_date: warrantyEndDate,
          days_remaining: warrantyDaysUntil(warrantyEndDate, asOf) ?? 0,
          bucket,
        });
      }

      const bucketCounts = new Map<WarrantyAgingBucket, number>(
        WARRANTY_AGING_BUCKETS.map((bucket) => [bucket, 0]),
      );
      let total = 0;
      for (const row of dateCounts) {
        const bucket = bucketFor(warrantyCalendarDate(row.warranty_end_date), asOf);
        if (!bucket) continue;
        const count = Number(row.count ?? 0) || 0;
        bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + count);
        total += count;
      }

      return {
        as_of: asOf,
        total,
        without_warranty: Number(withoutWarrantyRow?.count ?? 0),
        buckets: WARRANTY_AGING_BUCKETS.map((bucket) => ({
          bucket,
          count: bucketCounts.get(bucket) ?? 0,
          rows: grouped.get(bucket)!,
        })),
        truncated: rows.length > WARRANTY_ROW_LIMIT,
      };
    });
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/** The client's shared site audits, newest first. */
export const listClientSharedAudits = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  params: ListClientSharedAuditsParams = {},
): Promise<ListClientSharedAuditsResponse | ClientPortalActionError> => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await requireAuditReport(knex, user, tenant);
    if (refused) return refused;
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(MAX_AUDIT_LIMIT, Math.max(1, params.limit ?? DEFAULT_AUDIT_LIMIT));

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const visibility = await resolveAssetVisibility(trx, user, tenant);
      if (!mayReadAudits(visibility)) {
        return { audits: [], total: 0, page, limit, restrictedByAssetScope: true };
      }

      const rowQuery = sharedAuditQuery(trx, tenant, visibility);
      tenantDb(trx, tenant).tenantJoin(
        rowQuery,
        'client_locations',
        'asset_audits.location_id',
        'client_locations.location_id',
        { type: 'left' },
      );

      const [rows, countRow] = await Promise.all([
        rowQuery
          .orderBy('asset_audits.completed_at', 'desc')
          .limit(limit)
          .offset((page - 1) * limit)
          .select(
            'asset_audits.audit_id',
            'asset_audits.started_at',
            'asset_audits.completed_at',
            'asset_audits.portal_shared_at',
            'asset_audits.expected_count',
            'asset_audits.present_count',
            'asset_audits.missing_count',
            'asset_audits.unexpected_count',
            'client_locations.location_name',
          ),
        sharedAuditQuery(trx, tenant, visibility).count<{ count: string }>('asset_audits.audit_id as count').first(),
      ]);

      return {
        audits: (rows as Array<Record<string, unknown>>).map(auditSummary),
        total: Number(countRow?.count ?? 0),
        page,
        limit,
        restrictedByAssetScope: false,
      };
    });
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * One shared audit: what was found, what was not, and what was there that the
 * run did not expect. Returns null when the audit does not exist, is not this
 * client's, is not completed, or is not shared — the portal shows "no longer
 * available" either way, and which of those it was is the MSP's business.
 */
export const getClientSharedAudit = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  auditId: string,
): Promise<ClientSharedAuditDetail | null | ClientPortalActionError> => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await requireAuditReport(knex, user, tenant);
    if (refused) return refused;
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const visibility = await resolveAssetVisibility(trx, user, tenant);
      if (!mayReadAudits(visibility)) return null;

      const auditQuery = sharedAuditQuery(trx, tenant, visibility)
        .where('asset_audits.audit_id', auditId);
      tenantDb(trx, tenant).tenantJoin(
        auditQuery,
        'client_locations',
        'asset_audits.location_id',
        'client_locations.location_id',
        { type: 'left' },
      );
      const audit = await auditQuery.first(
        'asset_audits.audit_id',
        'asset_audits.started_at',
        'asset_audits.completed_at',
        'asset_audits.portal_shared_at',
        'asset_audits.expected_count',
        'asset_audits.present_count',
        'asset_audits.missing_count',
        'asset_audits.unexpected_count',
        'client_locations.location_name',
      );
      if (!audit) return null;

      const allItemRows: Array<{ asset_id: string; result: AssetAuditItemResult }> =
        await tenantScopedTable(trx, 'asset_audit_items', tenant)
          .where('asset_audit_items.audit_id', auditId)
          .whereIn('asset_audit_items.result', ['present', 'missing', 'unexpected'])
          .orderByRaw(
            "case asset_audit_items.result when 'missing' then 0 when 'unexpected' then 1 else 2 end",
          )
          .orderBy('asset_audit_items.asset_id')
          .limit(AUDIT_ITEM_LIMIT + 1)
          .select('asset_audit_items.asset_id', 'asset_audit_items.result');
      const truncated = allItemRows.length > AUDIT_ITEM_LIMIT;
      const itemRows = allItemRows.slice(0, AUDIT_ITEM_LIMIT);

      // Device identity is read through the portal's own asset gate, never from
      // the audit item: a run can name a device of another client (something
      // found on site that is not theirs), and that one is reported as a count
      // and a redacted row rather than as somebody else's serial number.
      const assetIds = itemRows.map((item) => item.asset_id);
      const deviceRows: Array<Record<string, unknown>> = assetIds.length > 0
        ? await portalDeviceQuery(trx, tenant, visibility).whereIn('assets.asset_id', assetIds)
        : [];
      const devices = new Map(deviceRows.map((row) => [String(row.asset_id), toDeviceRow(row)]));

      const buckets: Record<'present' | 'missing' | 'unexpected', ClientSharedAuditItem[]> = {
        present: [],
        missing: [],
        unexpected: [],
      };
      for (const item of itemRows) {
        const device = devices.get(item.asset_id) ?? null;
        const result = item.result as 'present' | 'missing' | 'unexpected';
        buckets[result].push({
          asset_id: device ? device.asset_id : null,
          result,
          device,
        });
      }
      const byName = (a: ClientSharedAuditItem, b: ClientSharedAuditItem) =>
        (a.device?.name ?? '').localeCompare(b.device?.name ?? '');

      return {
        ...auditSummary(audit as Record<string, unknown>),
        present: buckets.present.sort(byName),
        missing: buckets.missing.sort(byName),
        unexpected: buckets.unexpected.sort(byName),
        truncated,
      };
    });
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
