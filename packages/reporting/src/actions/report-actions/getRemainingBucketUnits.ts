'use server';

import { readClientBucketPools } from '../../lib/clientMetrics/readClientBucketPools';
import { remainingBucketMinutes } from '../../lib/clientMetrics/readBucketPeriod';
import { z } from 'zod';
import { createTenantKnex } from '@alga-psa/db';
import { withTransaction } from '@alga-psa/db';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { withAuth } from '@alga-psa/auth';
import { Knex } from 'knex'; // Import Knex type for query builder
import { clientReportAccessError, reportingActionErrorFrom, type ReportingActionError } from './reportingActionErrors';

// Define the schema for the input parameters
const InputSchema = z.object({
  clientId: z.string().guid(),
  currentDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid current date format (YYYY-MM-DD)",
  }),
});

// Define the structure for the returned data
export interface RemainingBucketUnitsResult {
  contract_line_id: string;
  contract_line_name: string;
  service_id: string;
  service_name: string;
  display_label: string;
  covers_all_services: boolean;
  total_minutes: number;
  minutes_used: number;
  rolled_over_minutes: number;
  remaining_minutes: number;
  period_start?: string;
  period_end?: string;
}

/**
 * Server action to fetch remaining units (hours) for active bucket pools
 * associated with a specific client for the current period.
 *
 * Weighted-burn model: a bucket is a line-owned pool. One row is returned per
 * pool; the display label is the pool name, the single member service name
 * (member-scoped pool), or a generic pool label (catch-all). `minutes_used`
 * is the pool's weighted consumption, so the numbers read correctly for both
 * 1x and weighted pools.
 *
 * @param input - Object containing clientId and currentDate.
 * @returns A promise that resolves to an array of bucket pool usage details.
 */
export const getRemainingBucketUnits = withAuth(async (
  user,
  { tenant },
  input: z.infer<typeof InputSchema>
): Promise<RemainingBucketUnitsResult[] | ReportingActionError> => {
  if (user.user_type !== 'internal') {
    return permissionError('Permission denied: this report is for internal users only', 'msp/reports:errors.report.access.internalOnly');
  }
  // Validate input
  const validationResult = InputSchema.safeParse(input);
  if (!validationResult.success) {
    return reportingActionErrorFrom(validationResult.error)!;
  }
  const { clientId, currentDate } = validationResult.data;

  const { knex } = await createTenantKnex();

  // A client-restricted user gets no report about a client outside their scope.
  const outOfScope = await clientReportAccessError(knex, tenant, user, clientId, 'billing', { clients: ['billing', 'contracts'] });
  if (outOfScope) return outOfScope;

  console.log(`Fetching remaining bucket units for client ${clientId} in tenant ${tenant} as of ${currentDate}`);

  try {
    const results: RemainingBucketUnitsResult[] = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const rawResults = await readClientBucketPools(trx, tenant, clientId, currentDate);

      return rawResults.map(row => {
        const totalMinutes = typeof row.total_minutes === 'string' ? parseFloat(row.total_minutes) : row.total_minutes;
        const minutesUsed = typeof row.minutes_used === 'string' ? parseFloat(row.minutes_used) : row.minutes_used;
        const rolledOverMinutes = typeof row.rolled_over_minutes === 'string' ? parseFloat(row.rolled_over_minutes) : row.rolled_over_minutes;
        const remainingMinutes = remainingBucketMinutes(totalMinutes, rolledOverMinutes, minutesUsed);
        // Leave unnamed pools to the viewer's translated fallback.
        const serviceName = row.service_name ?? '';
        const displayLabel = row.bucket_name || (serviceName ? `${row.contract_line_name} - ${serviceName}` : '');

        return {
          contract_line_id: row.contract_line_id,
          contract_line_name: row.contract_line_name,
          service_id: row.service_id ?? null,
          service_name: serviceName,
          display_label: displayLabel,
          covers_all_services: row.covers_all_services,
          total_minutes: totalMinutes,
          minutes_used: minutesUsed,
          rolled_over_minutes: rolledOverMinutes,
          remaining_minutes: remainingMinutes,
          period_start: row.period_start ? new Date(row.period_start).toISOString().split('T')[0] : undefined,
          period_end: row.period_end ? new Date(row.period_end).toISOString().split('T')[0] : undefined,
        };
      });
    });

    console.log(`Found ${results.length} active bucket pools for client ${clientId}`);
    return results;

  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error fetching remaining bucket units for client ${clientId} in tenant ${tenant}:`, error);
    throw error;
  }
});
