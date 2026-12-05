/**
 * "May this person see this report, for this client?" — asked once, in one place.
 *
 * Five consumers ask it: schedule creation, schedule update, recipient
 * qualification (at create AND again at every send), the list/manage gate, and
 * the owner check the send handler runs before it renders anything. They all
 * call THIS function, so a schedule can never deliver a report to someone the
 * hub would refuse — including the owner, whose access is what the job renders
 * with. When the hub card lands its own `assertReportAccess`, the internals
 * swap here and every caller follows.
 *
 * Deliberately capability-injected (product and tier are passed in): the
 * reporting package must not import the server's productAccess or the
 * licensing resolver, so the server hands them over at the call site.
 */
import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import { tierAtLeast, type ProductCode, type TenantTier, type IUserWithRoles } from '@alga-psa/types';
import { resolveReportClientScope } from '../reports/clientScope/reportClientScope';
import type { SchedulableReportMeta } from './catalog';
import type { ReportAccessRefusalReason } from './types';

export type { ReportAccessRefusalReason };

export interface ReportAccessRefusal {
  ok: false;
  reason: ReportAccessRefusalReason;
  /** English detail for the run log; the UI localizes from `reason`. */
  detail: string;
}

export type ReportAccessResult = { ok: true } | ReportAccessRefusal;

/** Product and tier of the tenant, resolved by the caller. */
export interface TenantEntitlement {
  productCode: ProductCode;
  tier: TenantTier;
}

/**
 * Work the rule may reuse when it is asked the same question about many people.
 *
 * Nothing is remembered between calls unless a caller hands one of these in, so
 * the answer for one user is never reused for another. Opening the recipient
 * picker asks about every internal user in the workspace, and without this each
 * of them costs their own roles read plus their own tenant-authorization probe.
 */
export interface ReportAccessCaches {
  /** Shared across calls so the tenant-authorization probe runs once, not per user. */
  authorization?: AuthorizationRequestCache;
  /** `${userId}|${resource}:${action}` → granted. Prefillable in one batch query. */
  permissions?: Map<string, boolean>;
}

/** The cache key a prefill has to use for `permissions`. */
export function permissionCacheKey(userId: string, permission: string): string {
  return `${userId}|${permission}`;
}

export function createReportAccessCaches(): Required<ReportAccessCaches> {
  return { authorization: new RequestLocalAuthorizationCache(), permissions: new Map() };
}

export interface CheckScheduledReportAccessInput {
  tenant: string;
  user: Pick<IUserWithRoles, 'user_id' | 'tenant' | 'user_type' | 'is_inactive'> & Partial<IUserWithRoles>;
  report: SchedulableReportMeta;
  /** The client the report is about; required for a per-client report. */
  clientId?: string | null;
  entitlement: TenantEntitlement;
  caches?: ReportAccessCaches;
}

function refuse(reason: ReportAccessRefusalReason, detail: string): ReportAccessRefusal {
  return { ok: false, reason, detail };
}

/**
 * The whole rule, in order: who you are, what you may do, what the workspace
 * has bought, and which clients you may read.
 */
export async function checkScheduledReportAccess(
  knex: Knex | Knex.Transaction,
  input: CheckScheduledReportAccessInput,
): Promise<ReportAccessResult> {
  const { tenant, user, report, entitlement } = input;

  if (user.user_type !== 'internal') {
    return refuse('not_internal', 'Scheduled reports are for internal users only');
  }
  if (user.is_inactive) {
    return refuse('inactive', 'The user is deactivated');
  }

  for (const permission of report.requiredPermissions) {
    const [resource, action] = permission.split(':');
    const cacheKey = permissionCacheKey(user.user_id, permission);
    let granted = input.caches?.permissions?.get(cacheKey);
    if (granted === undefined) {
      granted = await hasPermission(user as IUserWithRoles, resource, action, knex);
      input.caches?.permissions?.set(cacheKey, granted);
    }
    if (!granted) {
      return refuse('missing_permission', `Missing the ${permission} permission`);
    }
  }

  if (!report.products.includes(entitlement.productCode)) {
    return refuse(
      'product_not_included',
      `${report.reportId} is not part of the ${entitlement.productCode} product`,
    );
  }
  if (!tierAtLeast(entitlement.tier, report.minimumTier)) {
    return refuse('tier_not_included', `${report.reportId} needs the ${report.minimumTier} tier`);
  }

  // Client scope last: it is the only check that costs a statement for a tenant
  // that uses no client-narrowing bundles (one cached probe), and the cheaper
  // refusals above have already run.
  const scope = await resolveReportClientScope(knex, {
    tenant,
    user,
    requestCache: input.caches?.authorization,
  });
  if (report.perClient) {
    const clientId = input.clientId;
    if (!clientId) {
      return refuse('client_not_in_scope', `${report.reportId} needs a client`);
    }
    if (!(await scope.permitsClient(knex, tenant, clientId))) {
      return refuse('client_not_in_scope', 'That client is outside the user’s client scope');
    }
    return { ok: true };
  }

  // A tenant-wide report rendered for a client-narrowed user would either leak
  // the other clients' rows or silently report on a subset labelled as the
  // whole workspace. Neither is a report anyone asked for, so it is refused.
  if (scope.narrowed) {
    return refuse(
      'client_narrowed_user',
      `${report.reportId} covers the whole workspace, which this user’s client scope does not`,
    );
  }
  return { ok: true };
}
