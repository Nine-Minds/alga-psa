import type { SurveyQuerySource } from './surveyScope';

import {
  type SurveyDashboardData,
  type SurveyDashboardFilters,
  type SurveyClientSatisfactionSummary,
  type SurveyTicketSatisfactionSummary,
} from '@alga-psa/types';
import SurveyAnalyticsService from './SurveyAnalyticsService';

async function getDashboardData(
  knex: SurveyQuerySource,
  tenantId: string,
  filters?: SurveyDashboardFilters
): Promise<SurveyDashboardData> {
  const metrics = await SurveyAnalyticsService.getDashboardMetrics(knex, tenantId, filters);
  const [trend, distribution, topIssues, recentResponses] = await Promise.all([
    SurveyAnalyticsService.getResponseTrend(knex, tenantId, filters),
    SurveyAnalyticsService.getRatingDistribution(knex, tenantId, metrics.totalResponses, filters),
    SurveyAnalyticsService.getTopNegativeResponses(knex, tenantId, filters),
    SurveyAnalyticsService.getRecentResponses(knex, tenantId, filters),
  ]);

  return {
    metrics,
    trend,
    distribution,
    topIssues,
    recentResponses,
  };
}

async function getClientSummary(
  knex: SurveyQuerySource,
  tenantId: string,
  clientId: string
): Promise<SurveyClientSatisfactionSummary | null> {
  return SurveyAnalyticsService.getClientSummary(knex, tenantId, clientId);
}

async function getTicketSummary(
  knex: SurveyQuerySource,
  tenantId: string,
  ticketId: string
): Promise<SurveyTicketSatisfactionSummary | null> {
  return SurveyAnalyticsService.getTicketSummary(knex, tenantId, ticketId);
}

const SurveyDashboardService = {
  getDashboardData,
  getClientSummary,
  getTicketSummary,
};

export default SurveyDashboardService;
