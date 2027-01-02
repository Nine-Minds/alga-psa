'use server';

import { z } from 'zod';
import { createTenantKnex, resolveEffectiveTimeZone, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { ClientScopeRefusedError, resolveReportClientScope } from '../../lib/reports/clientScope';
import { queryClientHoursByService } from '../../lib/clientMetrics';
import { clientReportAccessError, reportingActionErrorFrom, type ReportingActionError } from './reportingActionErrors';

// Define the schema for the input parameters
const InputSchema = z.object({
  clientId: z.string().guid(),
  startDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid start date format",
  }),
  endDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid end date format",
  }),
  groupByServiceType: z.boolean().optional().default(false), // Option to group by Service Type instead of Service Name
});

// Define the structure for the returned data
export interface HoursByServiceResult {
  service_id: string;
  service_name: string;
  service_type_id?: string | null; // From service_catalog join
  service_type_name?: string | null; // From service_types join
  total_duration: number; // Sum of durations in minutes
}

/**
 * Server action to fetch total billable hours grouped by service type or service name
 * for a specific client within a given date range.
 *
 * @param input - Object containing clientId, startDate, endDate, and groupByServiceType flag.
 * @returns A promise that resolves to an array of aggregated hours by service.
 */
export const getHoursByServiceType = withAuth(async (
  user,
  { tenant },
  input: z.infer<typeof InputSchema>
): Promise<HoursByServiceResult[] | ReportingActionError> => {
  if (user.user_type !== 'internal') {
    return permissionError('Permission denied: this report is for internal users only', 'msp/reports:errors.report.access.internalOnly');
  }
  // Validate input
  const validationResult = InputSchema.safeParse(input);
  if (!validationResult.success) {
    return reportingActionErrorFrom(validationResult.error)!;
  }
  const { clientId, startDate, endDate, groupByServiceType } = validationResult.data;

  const { knex } = await createTenantKnex();

  // A client-restricted user gets no report about a client outside their scope.
  const outOfScope = await clientReportAccessError(knex, tenant, user, clientId, 'time_entry');
  if (outOfScope) return outOfScope;

  console.log(`Fetching hours by service for client ${clientId} in tenant ${tenant} from ${startDate} to ${endDate}`);

  try {
    const results: HoursByServiceResult[] = await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Shared with the portal card and the service summary, so every screen
      // counts the same entries for this client.
      const scope = await resolveReportClientScope(trx, { tenant, user, dataResources: { time_entries: ['time_entry'] } });
      const rows = await queryClientHoursByService(trx, tenant, clientId, {
        startDate,
        endDate,
        groupByServiceType,
        timeZone: await resolveEffectiveTimeZone(trx, tenant, user.user_id),
        billableOnly: true,
        narrowTimeEntries: (query) => {
          const result = scope.narrowTable(query, 'time_entries');
          if (result.ok === false) throw new ClientScopeRefusedError(result.refusal);
        },
      });

      return rows.map(row => ({
        // The query only returns catalogued services unless asked for the rest.
        service_id: row.service_id ?? '',
        service_name: row.service_name ?? '',
        service_type_id: row.service_type_id,
        service_type_name: row.service_type_name,
        total_duration: row.billable_minutes,
      }));
    });

    console.log(`Found ${results.length} service groupings for client ${clientId}`);
    return results;

  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error fetching hours by service for client ${clientId} in tenant ${tenant}:`, error);
    throw error;
  }
});
