'use server';

import { findReport } from '@alga-psa/reporting/catalog/reportCatalog';

import {
  type SurveyDashboardFilters,
  type SurveyDistributionBucket,
  type SurveyIssueSummary,
  type SurveyQuestionDistribution,
  type SurveyResponseListItem,
  type SurveyTrendPoint,
  type SurveyResponsePage,
} from '@alga-psa/types';
import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { reportAccessRefusal } from '@alga-psa/reporting/catalog/assertReportAccess';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import SurveyAnalyticsService from '../../services/SurveyAnalyticsService';

/**
 * CSAT analytics used to answer any signed-in session. Every action below now goes through the
 * `csat-analytics` catalog entry — internal, `reports.read` + `ticket.read`, tier floor — and reads through
 * a client-scoped handle, so a client-restricted viewer gets only their own clients' responses. Refusals are
 * returned rather than thrown so the server-rendered screens can show the catalogued sentence.
 */

export const getSurveyResponseTrend = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters
): Promise<SurveyTrendPoint[] | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-analytics', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-analytics', dataResources: findReport('csat-analytics')?.dataResources ?? {} });
  return SurveyAnalyticsService.getResponseTrend({ conn: knex, db }, tenant, filters);
});

export const getSurveyRatingDistribution = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters
): Promise<SurveyDistributionBucket[] | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-analytics', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-analytics', dataResources: findReport('csat-analytics')?.dataResources ?? {} });
  const totalResponses = await SurveyAnalyticsService.getDashboardMetrics(
    { conn: knex, db },
    tenant,
    filters
  );
  return SurveyAnalyticsService.getRatingDistribution(
    { conn: knex, db },
    tenant,
    totalResponses.totalResponses,
    filters
  );
});

export const getSurveyTopIssues = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters,
  limit: number = 5
): Promise<SurveyIssueSummary[] | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-analytics', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-analytics', dataResources: findReport('csat-analytics')?.dataResources ?? {} });
  return SurveyAnalyticsService.getTopNegativeResponses({ conn: knex, db }, tenant, filters, limit);
});

export const getSurveyRecentResponses = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters,
  limit: number = 10
): Promise<SurveyResponseListItem[] | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-analytics', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-analytics', dataResources: findReport('csat-analytics')?.dataResources ?? {} });
  return SurveyAnalyticsService.getRecentResponses({ conn: knex, db }, tenant, filters, limit);
});

export const getSurveyQuestionDistributions = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters
): Promise<SurveyQuestionDistribution[] | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-dashboard', knex);
  if (refused) return refused;
  // Form definitions are tenant configuration. The service only looks up
  // version IDs from responses already admitted by the client's scope.
  const db = await clientScopedTenantDb(knex, tenant, user, {
    reportId: 'csat-dashboard', dataResources: findReport('csat-dashboard')?.dataResources ?? {},
  });
  return SurveyAnalyticsService.getQuestionDistributions({ conn: knex, db }, tenant, filters);
});

export const getSurveyResponsesPage = withAuth(async (
  user,
  { tenant },
  params?: {
    filters?: SurveyDashboardFilters;
    page?: number;
    pageSize?: number;
  }
): Promise<SurveyResponsePage | ActionPermissionError | ActionMessageError> => {
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-analytics', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-analytics', dataResources: findReport('csat-analytics')?.dataResources ?? {} });
  return SurveyAnalyticsService.getResponsesPage({ conn: knex, db }, tenant, params);
});
