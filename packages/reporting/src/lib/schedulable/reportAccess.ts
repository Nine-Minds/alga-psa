/**
 * "May this person see this report, for this client?" — asked once, in one place.
 *
 * Five consumers ask it: schedule creation, schedule update, recipient
 * qualification (at create AND again at every send), the list/manage gate, and
 * the owner check the send handler runs before it renders anything. They all
 * call THIS function, so a schedule can never deliver a report to someone the
 * hub would refuse — including the owner, whose access is what the job renders
 * with. The hub’s `assertReportAccess` owns product, tier and permission policy;
 * delivery additionally checks the scope of the owner-rendered document.
 *
 * Deliberately capability-injected (product and tier are passed in): the
 * reporting package must not import the server's productAccess or the
 * licensing resolver, so the server hands them over at the call site.
 */
import type { Knex } from 'knex';
import { getUserWithRoles, tenantDb } from '@alga-psa/db';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { assertReportAccess, resolveRosterScope } from '../../catalog/assertReportAccess';
import { ClientScopeRefusedError } from '../reports/clientScope/refusal';
import { resolveProfitabilityFigures } from '../../catalog/profitabilityFigures';
import { reportScopeResources, type ReportId } from '../../catalog/reportCatalog';
import { RequestLocalAuthorizationCache, type AuthorizationRequestCache } from '@alga-psa/authorization/kernel';
import type { ProductCode, TenantTier, IUserWithRoles } from '@alga-psa/types';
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
 * picker shares the tenant-authorization probe, while the authoritative hub
 * policy checks each person’s permissions.
 */
export interface ReportAccessCaches {
  /** Shared across calls so the tenant-authorization probe runs once, not per user. */
  authorization?: AuthorizationRequestCache;
  /** Client existence and active profiles are shared across the recipient picker. */
  eligibleClients?: Set<string>;
}

export function createReportAccessCaches(): Required<ReportAccessCaches> {
  return { authorization: new RequestLocalAuthorizationCache(), eligibleClients: new Set() };
}

export interface CheckScheduledReportAccessInput {
  tenant: string;
  user: Pick<IUserWithRoles, 'user_id' | 'tenant' | 'user_type' | 'is_inactive'> & Partial<IUserWithRoles>;
  report: SchedulableReportMeta;
  /** The client the report is about; required for a per-client report. */
  clientId?: string | null;
  entitlement: TenantEntitlement;
  caches?: ReportAccessCaches;
  /** The person whose rows the delivered document contains. */
  dataOwnerId?: string;
  /** Capability discovery only: no report data or recipients are returned. */
  selectingClient?: boolean;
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

  let entry;
  try {
    entry = await assertReportAccess(user as IUserWithRoles, tenant, report.reportId as ReportId, knex, {
      product: entitlement.productCode,
      tier: entitlement.tier,
    });
  } catch (error) {
    if (error instanceof ClientScopeRefusedError) {
      return refuse('client_narrowed_user', error.message);
    }
    const key = getActionErrorMessageKey(error);
    if (key?.endsWith('productUnavailable')) return refuse('product_not_included', String(error));
    if (key?.endsWith('planRequired')) return refuse('tier_not_included', String(error));
    if (key?.endsWith('notPermitted') || key?.endsWith('internalOnly')) {
      return refuse('missing_permission', String(error));
    }
    throw error;
  }

  // The hub may show only the viewer's own/team hours. A document rendered as
  // its owner must never widen that roster for a recipient or schedule viewer.
  if (entry.employeeScope === 'roster-or-self' && input.dataOwnerId && input.dataOwnerId !== user.user_id) {
    const viewer = await resolveRosterScope(user as IUserWithRoles, knex);
    if (viewer.userIds !== null) {
      const owner = await getUserWithRoles(input.dataOwnerId, tenant);
      if (!owner) return refuse('missing_permission', 'The schedule owner no longer exists');
      const source = await resolveRosterScope(owner, knex);
      const allowed = new Set(viewer.userIds);
      if (source.userIds === null || source.userIds.some((id) => !allowed.has(id))) {
        return refuse('missing_permission', 'The document contains employees outside this user’s report roster');
      }
    }
  }

  // The file is rendered as its owner and the same bytes go to every recipient, so it
  // may hold no more than this person's own rules let them see.
  if (entry.id === 'profitability') {
    const requestCache = input.caches?.authorization;
    const figures = await resolveProfitabilityFigures(knex, { tenant, user: user as IUserWithRoles, requestCache });
    if (figures === 'refused') {
      return refuse('missing_permission', 'This user’s access rules hide fields the report needs');
    }
    if (figures === 'cost-hidden' && input.dataOwnerId && input.dataOwnerId !== user.user_id) {
      const owner = await getUserWithRoles(input.dataOwnerId, tenant);
      if (!owner) return refuse('missing_permission', 'The schedule owner no longer exists');
      if ((await resolveProfitabilityFigures(knex, { tenant, user: owner, requestCache })) === 'full') {
        return refuse('missing_permission', 'The document contains fields hidden from this user');
      }
    }
  }

  // Client scope last: it is the only check that costs a statement for a tenant
  // that uses no client-narrowing bundles (one cached probe), and the cheaper
  // refusals above have already run.
  const scope = await resolveReportClientScope(knex, {
    tenant,
    user,
    resources: reportScopeResources(entry),
    requestCache: input.caches?.authorization,
    dataResources: entry.dataResources,
    allowBillingFieldRedaction: entry.id === 'profitability',
  });
  if (report.perClient) {
    const clientId = input.clientId;
    if (!clientId && input.selectingClient) return { ok: true };
    if (!clientId) {
      return refuse('client_not_in_scope', `${report.reportId} needs a client`);
    }
    if (!(await scope.permitsClient(knex, tenant, clientId))) {
      return refuse('client_not_in_scope', 'That client is outside the user’s client scope');
    }
    // Cache only client facts after checking this particular viewer's scope.
    const key = `${tenant}:${report.reportId}:${clientId}`;
    if (input.caches?.eligibleClients?.has(key)) return { ok: true };
    const db = tenantDb(knex, tenant);
    if (!scope.narrowed && !(await db.table('clients').where({ client_id: clientId }).first('client_id'))) {
      return refuse('client_not_in_scope', 'That client no longer exists');
    }
    if (report.requiresBillingProfiles) {
      // Match the live comparison without creating a default profile during a permission check.
      const profiles = await db.table('client_billing_profiles')
        .where({ client_id: clientId, is_active: true }).limit(2).select('billing_profile_id');
      if (profiles.length < 2) {
        return refuse('profiles_required', 'This report requires two active billing profiles.');
      }
    }
    input.caches?.eligibleClients?.add(key);
    return { ok: true };
  }

  // Delivery of tenant-wide documents requires unrestricted data scope for
  // both owner and recipients. The hub may show a narrowed live view, but that
  // alone does not authorize receiving a different owner’s combined document.
  if (scope.narrowed) {
    return refuse(
      'client_narrowed_user',
      `${report.reportId} covers the whole workspace, which this user’s read scope does not`,
    );
  }
  return { ok: true };
}
