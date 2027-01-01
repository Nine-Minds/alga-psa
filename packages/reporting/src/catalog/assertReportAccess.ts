import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { isEnterprise } from '@alga-psa/core/features';
import { tenantDb, User } from '@alga-psa/db';
import { resolveTenantTier } from '@alga-psa/licensing';
import {
  resolveProductCode,
  tierAtLeast,
  type IUserWithRoles,
  type ProductCode,
  type TenantTier,
} from '@alga-psa/types';
import { CodedError } from '@alga-psa/ui/lib/errorHandling';
import { loadProductPrincipal } from '@shared/services/productPrincipal';
import {
  reportingActionErrorFrom,
  type ReportingActionError,
} from '../actions/report-actions/reportingActionErrors';
import { resolveReportClientScope } from '../lib/reports/clientScope/reportClientScope';
import { ClientScopeRefusedError } from '../lib/reports/clientScope/refusal';
import {
  findReport,
  isUnrestrictedOnly,
  reportScopeResources,
  type ReportCatalogEntry,
  type ReportId,
  type ReportRosterScope,
} from './reportCatalog';

/**
 * The server side of the catalog: the same definition the hub filters by, enforced where it counts.
 *
 * Every report data action calls this before it reads a row, and the `/msp/reports/<id>` route calls it
 * before it renders, so "hidden" and "inaccessible" are the same fact rather than two that can drift apart.
 * The refusals it throws are the shapes `reportingActionErrorFrom` already knows how to turn into catalogued,
 * localised action errors.
 */

/**
 * The four sentences a refused viewer may be shown. Keyed rather than hard-coded English: the diagnostic in
 * `Error.message` is for logs, and the key is what `withAuth` rewrites into the caller's language before the
 * payload leaves the server.
 */
const ACCESS_MESSAGE_KEYS = {
  internalOnly: 'msp/reports:errors.report.access.internalOnly',
  productUnavailable: 'msp/reports:errors.report.access.productUnavailable',
  planRequired: 'msp/reports:errors.report.access.planRequired',
  notPermitted: 'msp/reports:errors.report.access.notPermitted',
} as const;

/**
 * A permission-denied throw in the shape the reporting error mapper turns into a permission error.
 *
 * `CodedError` rather than a bare `Error` so the refusal carries its own i18n key: a plain
 * `Permission denied: …` string would reach the viewer as untranslated English (and, across the server-action
 * boundary, as nothing at all).
 */
function denied(reason: string, messageKey: string): CodedError {
  return new CodedError(`Permission denied: ${reason}`, 'PERMISSION_DENIED', messageKey);
}

async function resolveProduct(tenant: string, userId: string): Promise<ProductCode | null> {
  try {
    const { rawProductCode } = await loadProductPrincipal({ tenantId: tenant, userId });
    return resolveProductCode(rawProductCode).productCode;
  } catch {
    // A product lookup that cannot answer must not silently widen access.
    return null;
  }
}

export interface AssertReportAccessOptions {
  /** Skip the product probe when the caller has already resolved it (the route has). */
  product?: ProductCode;
  /** Skip the tier probe when the caller has already resolved it. */
  tier?: TenantTier;
}

/**
 * Refuse unless `user` may run `reportId`, in this order: internal-only, product, tier, every required
 * permission, and — for a report that cannot be limited to a set of clients — an unnarrowed subject.
 *
 * Returns the catalog entry so callers can read `clientScope` / `employeeScope` without a second lookup.
 */
export async function assertReportAccess(
  user: IUserWithRoles,
  tenant: string,
  reportId: ReportId,
  knex: Knex,
  options: AssertReportAccessOptions = {},
): Promise<ReportCatalogEntry> {
  const entry = findReport(reportId);
  // An unknown id is refused exactly like a forbidden one, so probing ids tells a caller nothing.
  if (!entry) throw denied(`unknown report ${reportId}`, ACCESS_MESSAGE_KEYS.notPermitted);

  if (user.user_type !== 'internal') {
    throw denied('reports are for internal users only', ACCESS_MESSAGE_KEYS.internalOnly);
  }

  const product = options.product ?? (await resolveProduct(tenant, user.user_id));
  if (!product || !entry.products.includes(product)) {
    throw denied(`${entry.id} is not available for this product`, ACCESS_MESSAGE_KEYS.productUnavailable);
  }

  // CE compiles every tier in, so only EE gates on it — matching assertTenantTierAccess.
  if (isEnterprise) {
    const tier = options.tier ?? (await resolveTenantTier(tenant));
    if (!tierAtLeast(tier, entry.minimumTier)) {
      throw denied(
        `${entry.id} requires the ${entry.minimumTier} plan or higher`,
        ACCESS_MESSAGE_KEYS.planRequired,
      );
    }
  }

  for (const permission of entry.requiredPermissions) {
    if (!(await hasPermission(user, permission.resource, permission.action, knex))) {
      throw denied(`Cannot read ${permission.resource}`, ACCESS_MESSAGE_KEYS.notPermitted);
    }
  }

  if (isUnrestrictedOnly(entry)) {
    const scope = await resolveReportClientScope(knex, { tenant, user, resources: reportScopeResources(entry) });
    if (scope.narrowed) {
      throw new ClientScopeRefusedError({
        code: entry.clientScope.reason,
        reportId: entry.id,
        // The catalogued sentences for `undeclared_table`, `unsupported_join` and `not_client_attributable`
        // name the table to blame, so an entry using one of those codes declares it.
        table: entry.clientScope.table,
        reason:
          entry.clientScope.reason === 'unnarrowable_report'
            ? 'it totals the ledgers of every client together and has no per-row client limit'
            : 'it reads data that is not attributable to a client',
      });
    }
  }

  return entry;
}

/**
 * The same gate, as a returned error rather than a throw.
 *
 * For the report actions that answer with an error shape instead of throwing (the billing, opportunity and
 * inventory ones): `null` means go ahead, anything else is the catalogued, localised refusal to return.
 */
export async function reportAccessRefusal(
  user: IUserWithRoles,
  tenant: string,
  reportId: ReportId,
  knex: Knex,
  options: AssertReportAccessOptions = {},
): Promise<ReportingActionError | null> {
  try {
    await assertReportAccess(user, tenant, reportId, knex, options);
    return null;
  } catch (error) {
    const mapped = reportingActionErrorFrom(error);
    if (mapped) return mapped;
    throw error;
  }
}

/** Which people's rows a `roster-or-self` report may show; `userIds: null` means the whole roster. */
export interface RosterScope {
  /** Whose work the figures cover, which the payload passes on so the viewer is told. */
  scope: ReportRosterScope;
  /** The user ids in scope, or `null` for everyone. */
  userIds: string[] | null;
}

/**
 * Whose hours a `roster-or-self` report may show.
 *
 * The same rule time delegation documents and timesheet approval applies: seeing someone else's time
 * needs `time_sheet:approve`, and `time_sheet:read_all` only widens that from the people you manage to
 * everyone (see `assertCanActOnBehalf` / `fetchTimeSheetsForApproval` in @alga-psa/scheduling). Reading
 * `read_all` on its own would be the wrong predicate — the permission catalog grants it to Technician
 * and withholds it from Manager, so it would hand the roster to the technicians and withhold it from
 * the people who approve their timesheets.
 *
 * The managed set is resolved here rather than imported from @alga-psa/scheduling because
 * reporting -> scheduling -> clients -> inventory -> reporting is a cycle; the two readers of the rule
 * resolve the same two tables (`teams.manager_id` and the reports-to chain).
 */
export async function resolveRosterScope(user: IUserWithRoles, knex: Knex): Promise<RosterScope> {
  if (!(await hasPermission(user, 'time_sheet', 'approve', knex))) {
    return { scope: 'self', userIds: [user.user_id] };
  }
  if (await hasPermission(user, 'time_sheet', 'read_all', knex)) {
    return { scope: 'all', userIds: null };
  }

  const scopedDb = tenantDb(knex, user.tenant);
  const teamQuery = scopedDb.table('teams').where({ 'teams.manager_id': user.user_id });
  scopedDb.tenantJoin(teamQuery, 'team_members', 'teams.team_id', 'team_members.team_id');
  const teamRows = (await teamQuery.select('team_members.user_id')) as { user_id: string }[];

  const managed = new Set<string>([user.user_id]);
  for (const row of teamRows) managed.add(row.user_id);
  for (const userId of await User.getReportsToSubordinateIds(knex, user.user_id)) managed.add(userId);

  const userIds = [...managed];
  // An approver who manages nobody is looking at their own work and nothing else; one who manages a team
  // is looking at that team and not the tenant. Either way the figures are narrower than the report's
  // title promises, so the payload says which it is.
  return { scope: userIds.length === 1 ? 'self' : 'managed', userIds };
}
