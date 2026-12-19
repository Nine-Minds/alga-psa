'use server';

/**
 * The MSP side of the client service summary.
 *
 * Internal staff only — the portal has its own action
 * (`getClientPortalServiceSummary`) which never takes a client id. The gates
 * here are deliberately per-source-area rather than one all-or-nothing check:
 * a dispatcher with `reports:read` but no `billing:read` should still be able
 * to print a client's ticket and SLA story, with the hours and bucket sections
 * declared missing rather than silently absent.
 */

import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import { resolveNarrowedReadScope } from '@alga-psa/authorization/readScope';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { assertReportAccess } from '../catalog/assertReportAccess';
import { reportTimeZone } from '../lib/reportExecutionClock';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { createTenantKnex, localDateForInstant, resolveEffectiveTimeZone } from '@alga-psa/db';
import { assertTenantTierAccess } from '@alga-psa/licensing';
import { TIER_FEATURES } from '@alga-psa/types';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';
import {
  clampReportRangeToToday,
  resolveReportRange,
  type ReportRangeInput,
} from './reportRange';
import {
  buildClientServiceSummary,
  type ClientServiceSummary,
  type ClientServiceSummaryOmission,
  type ClientServiceSummarySection,
} from './report-actions/clientServiceSummary';
import {
  clientOutOfScopeError,
  reportingActionErrorFrom,
  type ReportingActionError,
} from './report-actions/reportingActionErrors';

export type {
  ClientServiceSummary,
  ClientServiceSummaryBucket,
  ClientServiceSummaryCsat,
  ClientServiceSummaryHours,
  ClientServiceSummaryOmission,
  ClientServiceSummaryOmissionReason,
  ClientServiceSummaryProjectRow,
  ClientServiceSummaryProjects,
  ClientServiceSummarySection,
  ClientServiceSummarySla,
  ClientServiceSummaryTicketRow,
  ClientServiceSummaryTickets,
} from './report-actions/clientServiceSummary';

/** Whether the tenant's product reaches the survey surface at all. */
async function tenantHasSurveys(tenant: string, userId: string): Promise<boolean> {
  try {
    await assertPsaOnlyTenantAccess({ tenantId: tenant, userId }, 'survey_actions');
    return true;
  } catch {
    return false;
  }
}

export const getClientServiceSummaryReport = withAuth(
  async (
    user,
    { tenant },
    clientId: string,
    rangeInput?: ReportRangeInput,
  ): Promise<ClientServiceSummary | ReportingActionError> => {
    try {
      // The reports surface is internal-only. Checked before anything else so a
      // portal role that somehow held `reports:read` could still not get here.
      if (user.user_type !== 'internal') {
        return permissionError('Permission denied: this report is for internal users only', 'msp/reports:errors.report.access.internalOnly');
      }
      if (typeof clientId !== 'string' || clientId.trim() === '') {
        return actionError('A client is required for this report.', 'msp/reports:reportsPage.serviceSummary.pickClient');
      }

      const requestedWindow = resolveReportRange(rangeInput);
      const { knex } = await createTenantKnex();

      if (!(await hasPermission(user, 'reports', 'read', knex))) {
        return permissionError('Permission denied: Cannot read reports', 'msp/reports:errors.report.access.notPermitted');
      }
      await assertTenantTierAccess(tenant, TIER_FEATURES.CLIENT_SERVICE_SUMMARY);

      // Reading one named client needs client:read, and the client has to be
      // one this (possibly portfolio-restricted) user may read at all.
      if (!(await hasPermission(user, 'client', 'read', knex))) {
        return permissionError('Permission denied: Cannot read clients', 'msp/reports:errors.report.access.notPermitted');
      }
      await assertReportAccess(user, tenant, 'client-service-summary', knex);
      const outOfScope = await clientOutOfScopeError(knex, tenant, user, clientId);
      if (outOfScope) return outOfScope;

      const timeZone = requestedWindow.range
        ? reportTimeZone(tenant, requestedWindow.range.timeZone)
          ?? await resolveEffectiveTimeZone(knex, tenant, user.user_id)
        : 'UTC';
      const reportWindow = requestedWindow.range
        ? clampReportRangeToToday(requestedWindow, localDateForInstant(new Date(), timeZone).toString())
        : requestedWindow;

      const [canReadTickets, canReadBilling, canReadProjects, hasSurveys] = await Promise.all([
        hasPermission(user, 'ticket', 'read', knex),
        hasPermission(user, 'billing', 'read', knex),
        hasPermission(user, 'project', 'read', knex),
        tenantHasSurveys(tenant, user.user_id),
      ]);

      // These aggregates span the entire client. A narrowed or redacted read
      // cannot safely supply a complete section, even if the client is visible.
      const requestCache = new RequestLocalAuthorizationCache();
      const narrowed = async (resourceType: string, granted: boolean) =>
        granted && !!(await resolveNarrowedReadScope(knex, { tenant, user, resourceType, requestCache }));
      const [ticketsLimited, projectsLimited, timeLimited] = await Promise.all([
        narrowed('ticket', canReadTickets),
        narrowed('project', canReadProjects),
        narrowed('time_entry', canReadBilling || canReadProjects),
      ]);

      const sections: ClientServiceSummarySection[] = [];
      const omitted: ClientServiceSummaryOmission[] = [];
      const include = (section: ClientServiceSummarySection, allowed: boolean, limited: boolean) => {
        if (allowed && !limited) sections.push(section);
        else omitted.push({ section, reason: allowed ? 'scope' : 'permission' });
      };

      include('tickets', canReadTickets, ticketsLimited);
      include('sla', canReadTickets, ticketsLimited);
      include('hours', canReadBilling, timeLimited);
      include('buckets', canReadBilling, timeLimited);
      include('projects', canReadProjects, projectsLimited || timeLimited);
      // The Surveys catalog on main also requires ticket:read.
      include('csat', hasSurveys && canReadTickets, ticketsLimited);

      return await buildClientServiceSummary(knex, tenant, clientId, reportWindow, timeZone, {
        sections,
        omitted,
        detail: true,
      });
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

/**
 * Whether the signed-in user may open the summary for this client — the probe
 * behind the client page's tab, so a client-restricted internal user never
 * sees a tab onto a refusal. Resolves false on any failure.
 */
export const hasClientServiceSummaryAccess = withAuth(
  async (user, { tenant }, clientId: string): Promise<boolean> => {
    try {
      if (user.user_type !== 'internal') return false;
      if (typeof clientId !== 'string' || clientId.trim() === '') return false;
      const { knex } = await createTenantKnex();
      if (!(await hasPermission(user, 'reports', 'read', knex))) return false;
      if (!(await hasPermission(user, 'client', 'read', knex))) return false;
      await assertTenantTierAccess(tenant, TIER_FEATURES.CLIENT_SERVICE_SUMMARY);
      await assertReportAccess(user, tenant, 'client-service-summary', knex);
      return (await clientOutOfScopeError(knex, tenant, user, clientId)) === null;
    } catch {
      return false;
    }
  },
);
