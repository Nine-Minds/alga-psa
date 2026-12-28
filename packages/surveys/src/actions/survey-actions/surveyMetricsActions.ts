'use server';

import { findReport } from '@alga-psa/reporting/catalog/reportCatalog';

import type { SurveyDashboardFilters, SurveyDashboardMetrics } from '@alga-psa/types';
import { createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { reportAccessRefusal } from '@alga-psa/reporting/catalog/assertReportAccess';
import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import SurveyAnalyticsService from '../../services/SurveyAnalyticsService';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';

/**
 * The CSAT dashboard's headline metrics, on their own.
 *
 * These are the same numbers `getSurveyDashboardData` composes, so they answer to the same `csat-dashboard`
 * catalog entry and the same client scope. Without that, this action would be the way around the gate: a
 * server action is callable by any signed-in session, whatever screen does or does not link to it.
 */
export const getSurveyMetrics = withAuth(async (
  user,
  { tenant },
  filters?: SurveyDashboardFilters
): Promise<SurveyDashboardMetrics | ActionPermissionError | ActionMessageError> => {
  await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'survey_actions');
  const { knex } = await createTenantKnex();
  const refused = await reportAccessRefusal(user, tenant, 'csat-dashboard', knex);
  if (refused) return refused;
  const db = await clientScopedTenantDb(knex, tenant, user, { reportId: 'csat-dashboard', dataResources: findReport('csat-dashboard')?.dataResources ?? {} });
  return SurveyAnalyticsService.getDashboardMetrics({ conn: knex, db }, tenant, filters);
});
