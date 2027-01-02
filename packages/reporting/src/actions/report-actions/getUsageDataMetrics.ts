'use server';

import { z } from 'zod';
import { createTenantKnex, getPermittedBillingProfileIdsForPortalUser, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { isClientUserType, type IUsageRecord } from '@alga-psa/types';
import { Knex } from 'knex'; // Import Knex type
import { clientReportAccessError, reportingActionErrorFrom, type ReportingActionError } from './reportingActionErrors';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { resolveUnitOfMeasure } from '@alga-psa/core/unitOfMeasure';

// Define the schema for the input parameters
const InputSchema = z.object({
  clientId: z.string().guid(),
  startDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid start date format (YYYY-MM-DD)",
  }),
  endDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid end date format (YYYY-MM-DD)",
  }),
});

// Define the structure for the returned data (Total Usage per Service)
export interface UsageMetricResult {
  service_id: string;
  service_name: string;
  unit_of_measure: string | null;
  total_quantity: number;
}

/**
 * Server action to fetch key usage data metrics for a specific client
 * within a given date range. Currently implements "Total Usage per Service".
 *
 * @param input - Object containing clientId, startDate, and endDate.
 * @returns A promise that resolves to an array of usage metrics.
 */
export const getUsageDataMetrics = withAuth(async (
  user,
  { tenant },
  input: z.infer<typeof InputSchema>
): Promise<UsageMetricResult[] | ReportingActionError> => {
  // Validate input
  const validationResult = InputSchema.safeParse(input);
  if (!validationResult.success) {
    return reportingActionErrorFrom(validationResult.error)!;
  }
  const { clientId, startDate, endDate } = validationResult.data;

  const { knex } = await createTenantKnex();

  // A client-restricted user gets no report about a client outside their scope.
  const outOfScope = await clientReportAccessError(knex, tenant, user, clientId, 'billing');
  if (outOfScope) return outOfScope;

  console.log(`Fetching usage metrics for client ${clientId} in tenant ${tenant} from ${startDate} to ${endDate}`);

  try {
    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Organization totals cannot be attributed to the caller's permitted profiles.
      if (isClientUserType(user.user_type) &&
          await getPermittedBillingProfileIdsForPortalUser(trx, tenant, user, clientId) !== null) {
        return permissionError('Permission denied: Cannot read report data', 'msp/reports:errors.report.access.notPermitted');
      }
      const db = tenantDb(trx, tenant);
      const query = db.table<IUsageRecord>('usage_tracking as ut');
      db.tenantJoin(query, 'service_catalog as sc', 'ut.service_id', 'sc.service_id');

      query
        .where('ut.client_id', clientId)
        .andWhere('ut.usage_date', '>=', startDate)
        .andWhere('ut.usage_date', '<=', endDate)
        .select(
          'ut.service_id',
          'sc.service_name',
          'sc.unit_of_measure',
          'sc.unit_code',
          'sc.billing_method',
          trx.raw('SUM(ut.quantity) as total_quantity')
        )
        .groupBy('ut.service_id', 'sc.service_name', 'sc.unit_of_measure', 'sc.unit_code', 'sc.billing_method')
        .orderBy('sc.service_name');

      const rawResults: any[] = await query;

      // Map results, ensuring total_quantity is a number
      return rawResults.map(row => ({
        service_id: row.service_id,
        service_name: row.service_name,
        unit_of_measure: resolveUnitOfMeasure({ catalog: { code: row.unit_code, label: row.unit_of_measure }, fallback: row.billing_method === 'hourly' ? 'HUR' : 'C62' }).label,
        total_quantity: typeof row.total_quantity === 'string' ? parseFloat(row.total_quantity) : row.total_quantity,
      }));
    });

  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error fetching usage metrics for client ${clientId} in tenant ${tenant}:`, error);
    throw error;
  }
});
