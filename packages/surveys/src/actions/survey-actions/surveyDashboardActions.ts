'use server';

import { findReport } from '@alga-psa/reporting/catalog/reportCatalog';

import {
  type SurveyDashboardData,
  type SurveyDashboardFilters,
  type SurveyTicketSatisfactionSummary,
  type SurveyClientSatisfactionSummary,
} from '@alga-psa/types';
import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { reportAccessRefusal } from '@alga-psa/reporting/catalog/assertReportAccess';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import SurveyDashboardService from '../../services/SurveyDashboardService';

/**
 * The CSAT dashboard used to answer any signed-in session. It is a report, so it now goes through the
 * report catalog like every other: internal users holding `reports.read` + `ticket.read`, at or above the
 * entry's tier, and a client-restricted viewer sees only their own clients' responses.
 *
 * The refusal is returned, not thrown: these screens are server components, and a throw there is an error
 * page rather than a sentence explaining that the report is not for this role.
 */
export const getSurveyDashboardData = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters
): Promise<SurveyDashboardData | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-dashboard', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-dashboard', dataResources: findReport('csat-dashboard')?.dataResources ?? {} });
  return SurveyDashboardService.getDashboardData({ conn: knex, db }, tenant, filters);
});

// The two summaries below are the satisfaction cards on a client and on a ticket, not reports: they are
// deliberately left on their own pages' gates rather than pulled behind the CSAT report entry, which would
// hide them from every role that can open a ticket but holds no `reports.read`.
export const getSurveyClientSummary = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<SurveyClientSatisfactionSummary | null> => {
  const { knex } = await createTenantKnex();
  return SurveyDashboardService.getClientSummary(knex, tenant, clientId);
});

export const getSurveyTicketSummary = withAuth(async (
  _user,
  { tenant },
  ticketId: string
): Promise<SurveyTicketSatisfactionSummary | null> => {
  const { knex } = await createTenantKnex();
  return SurveyDashboardService.getTicketSummary(knex, tenant, ticketId);
});
