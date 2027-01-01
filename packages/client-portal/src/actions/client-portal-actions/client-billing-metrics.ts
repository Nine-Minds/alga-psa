'use server';

import { z } from 'zod';
import { createTenantKnex, withTransaction, tenantDb, resolveEffectiveTimeZone, resolveTenantToday } from '@alga-psa/db';
import { Knex } from 'knex';
import { IUsageRecord } from '@alga-psa/types';
import { toPlainDate, formatDateOnly } from '@alga-psa/core';
import { withAuth } from '@alga-psa/auth';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import { hasClientBillingReadPermission } from './clientBillingPermissions';
import { getPermittedBillingProfileIds } from './clientBillingProfileAccess';
import { clientPortalActionErrorFrom, type ClientPortalActionError } from './clientPortalActionErrors';
// The hours-by-service and bucket-usage queries are shared with the client
// service summary report, so the portal card and the printed report can never
// quote different numbers for the same client and period.
import {
  queryClientBucketUsage,
  queryClientHoursByService,
} from '@alga-psa/reporting/lib/clientMetrics';

// Define the schema for the hours by service input parameters
const HoursByServiceInputSchema = z.object({
  startDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid start date format",
  }),
  endDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid end date format",
  }),
  groupByServiceType: z.boolean().optional().default(false),
});

// Define the structure for the hours by service returned data
export interface ClientHoursByServiceResult {
  service_id: string;
  service_name: string;
  service_type_id?: string | null;
  service_type_name?: string | null;
  total_duration: number; // Sum of durations in minutes
}

/**
 * Server action to fetch total billable hours grouped by service type or service name
 * for the client's client within a given date range.
 *
 * @param input - Object containing startDate, endDate, and groupByServiceType flag.
 * @returns A promise that resolves to an array of aggregated hours by service.
 */
export const getClientHoursByService = withAuth(async (
  user,
  { tenant },
  input: z.infer<typeof HoursByServiceInputSchema>
): Promise<ClientHoursByServiceResult[] | ClientPortalActionError> => {
  // Validate input
  const validationResult = HoursByServiceInputSchema.safeParse(input);
  if (!validationResult.success) {
    const errorMessages = validationResult.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
    return clientPortalActionErrorFrom(new Error(`Validation Error: ${errorMessages}`))!;
  }
  const { startDate, endDate, groupByServiceType } = validationResult.data;

  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);

      // Get user's client_id
      const userRecord = await scopedDb.table('users')
        .where({
          user_id: user.user_id,
        })
        .first();

      if (!userRecord?.contact_id) {
        throw new Error('User not associated with a contact');
      }

      const contact = await scopedDb.table('contacts')
        .where({
          contact_name_id: userRecord.contact_id,
        })
        .first();

      if (!contact?.client_id) {
        throw new Error('Contact not associated with a client');
      }

      const clientId = contact.client_id;

      const hasAccess = await hasClientBillingReadPermission(trx, user, tenant);
      if (!hasAccess || (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      console.log(`Fetching hours by service for client client ${clientId} in tenant ${tenant} from ${startDate} to ${endDate}`);

      // The query lives in @alga-psa/reporting so the summary report counts the
      // same entries. This card has always shown billable minutes only.
      const rows = await queryClientHoursByService(trx, tenant, clientId, {
        startDate,
        endDate,
        groupByServiceType,
        timeZone: await resolveEffectiveTimeZone(trx, tenant, user.user_id),
        billableOnly: true,
      });

      const results: ClientHoursByServiceResult[] = rows.map(row => ({
        // This card is a per-service breakdown, so every row it asks for has a
        // service; the shared row type allows a null because the summary report
        // also asks for the time logged without one.
        service_id: row.service_id ?? '',
        service_name: row.service_name ?? '',
        service_type_id: row.service_type_id,
        service_type_name: row.service_type_name,
        total_duration: row.billable_minutes,
      }));

      console.log(`Found ${results.length} service groupings for client client ${clientId}`);
      return results;
    });

    return result;
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`Error fetching hours by service in tenant ${tenant}:`, error);
    throw error;
  }
});

// Define the schema for the usage metrics input parameters
const UsageMetricsInputSchema = z.object({
  startDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid start date format (YYYY-MM-DD)",
  }),
  endDate: z.string().refine((date) => !isNaN(Date.parse(date)), {
    message: "Invalid end date format (YYYY-MM-DD)",
  }),
});

// Define the structure for the usage metrics returned data
export interface ClientUsageMetricResult {
  service_id: string;
  service_name: string;
  unit_of_measure: string | null;
  total_quantity: number;
}

/**
 * Server action to fetch key usage data metrics for the client's client
 * within a given date range.
 *
 * @param input - Object containing startDate and endDate.
 * @returns A promise that resolves to an array of usage metrics.
 */
export const getClientUsageMetrics = withAuth(async (
  user,
  { tenant },
  input: z.infer<typeof UsageMetricsInputSchema>
): Promise<ClientUsageMetricResult[] | ClientPortalActionError> => {
  // Validate input
  const validationResult = UsageMetricsInputSchema.safeParse(input);
  if (!validationResult.success) {
    const errorMessages = validationResult.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
    return clientPortalActionErrorFrom(new Error(`Validation Error: ${errorMessages}`))!;
  }
  const { startDate, endDate } = validationResult.data;

  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);

      // Get user's client_id
      const userRecord = await scopedDb.table('users')
        .where({
          user_id: user.user_id,
        })
        .first();

      if (!userRecord?.contact_id) {
        throw new Error('User not associated with a contact');
      }

      const contact = await scopedDb.table('contacts')
        .where({
          contact_name_id: userRecord.contact_id,
        })
        .first();

      if (!contact?.client_id) {
        throw new Error('Contact not associated with a client');
      }

      const clientId = contact.client_id;

      const hasAccess = await hasClientBillingReadPermission(trx, user, tenant);
      if (!hasAccess || (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      console.log(`Fetching usage metrics for client client ${clientId} in tenant ${tenant} from ${startDate} to ${endDate}`);

      const query = scopedDb.table<IUsageRecord>('usage_tracking as ut')
      .where('ut.client_id', clientId)
        .andWhere(trx.raw('ut.usage_date::date'), '>=', startDate)
        .andWhere(trx.raw('ut.usage_date::date'), '<=', endDate)
        .select(
          'ut.service_id',
          'sc.service_name',
          'sc.unit_of_measure',
          trx.raw('SUM(ut.quantity) as total_quantity')
        )
        .groupBy('ut.service_id', 'sc.service_name', 'sc.unit_of_measure')
        .orderBy('sc.service_name');
      scopedDb.tenantJoin(query, 'service_catalog as sc', 'ut.service_id', 'sc.service_id');

      const rawResults: any[] = await query;

      // Map results, ensuring total_quantity is a number
      const results: ClientUsageMetricResult[] = rawResults.map(row => ({
        service_id: row.service_id,
        service_name: row.service_name,
        unit_of_measure: row.unit_of_measure,
        total_quantity: typeof row.total_quantity === 'string' ? parseFloat(row.total_quantity) : row.total_quantity,
      }));

      console.log(`Found ${results.length} usage metric groupings for client client ${clientId}`);
      return results;
    });

    return result;
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`Error fetching usage metrics in tenant ${tenant}:`, error);
    throw error;
  }
});

// Define the structure for the bucket usage returned data
export interface ClientBucketUsageResult {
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
  percentage_used: number;
  percentage_remaining: number;
  hours_total: number;
  hours_used: number;
  hours_remaining: number;
}

/**
 * Server action to fetch historical bucket usage across multiple periods for the client's account.
 *
 * @param serviceId - Optional service ID to filter by specific service
 * @returns Array of historical bucket usage data grouped by service
 */
export const getClientBucketUsageHistory = withAuth(async (
  user,
  { tenant },
  serviceId?: string
): Promise<{
  service_id: string;
  service_name: string;
  contract_line_name: string;
  covers_all_services: boolean;
  history: Array<{
    period_start: string;
    period_end: string;
    percentage_used: number;
    hours_used: number;
    hours_total: number;
  }>;
}[] | ClientPortalActionError> => {
  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);

      const userRecord = await scopedDb.table('users').where({ user_id: user.user_id }).first();
      if (!userRecord?.contact_id) throw new Error('User not associated with a contact');

      const contact = await scopedDb.table('contacts').where({ contact_name_id: userRecord.contact_id }).first();
      if (!contact?.client_id) throw new Error('Contact not associated with a client');

      const clientId = contact.client_id;

      const hasAccess = await hasClientBillingReadPermission(trx, user, tenant);
      if (!hasAccess || (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      let query: any = scopedDb.table('bucket_usage as bu')
        .where('bu.client_id', clientId)
      // Weighted-burn pool keying: usage rows point at the pool.
      scopedDb.tenantJoin(query, 'contract_line_buckets as clb', 'bu.bucket_id', 'clb.bucket_id');
      scopedDb.tenantJoin(query, 'contract_lines as cl', 'clb.contract_line_id', 'cl.contract_line_id');
      scopedDb.tenantJoin(query, 'contract_line_bucket_services as first_member', 'first_member.bucket_id', 'clb.bucket_id', {
        type: 'left',
        on(join) {
          join.andOn('first_member.service_id', '=', trx.raw('(' +
            'SELECT ms.service_id FROM contract_line_bucket_services ms ' +
            'WHERE ms.tenant = first_member.tenant AND ms.bucket_id = first_member.bucket_id ' +
            'ORDER BY ms.service_id ASC LIMIT 1' +
          ')'));
        },
      });
      scopedDb.tenantJoin(query, 'service_catalog as sc', 'first_member.service_id', 'sc.service_id', {
        type: 'left',
      });

      if (serviceId) {
        query = query.andWhere('clb.covers_all_services', false).andWhere('first_member.service_id', serviceId);
      }

      query = query
        .select(
          'clb.bucket_id',
          'clb.bucket_name',
          'clb.covers_all_services',
          'clb.total_minutes',
          'first_member.service_id',
          'sc.service_name',
          'cl.contract_line_id',
          'cl.contract_line_name',
          'bu.period_start',
          'bu.period_end',
          'bu.minutes_used',
          'bu.rolled_over_minutes'
        )
        .orderBy('clb.bucket_id')
        .orderBy('bu.period_start', 'desc');

      const rawResults: any[] = await query;

      // Group by pool; the display identity is the pool name or the first
      // member service. A pool with neither is named by the viewer's screen.
      const serviceMap = new Map<string, { service_id: string; service_name: string; contract_line_name: string; covers_all_services: boolean; history: Array<{ period_start: string; period_end: string; percentage_used: number; hours_used: number; hours_total: number; }>; }>();

      rawResults.forEach(row => {
        const totalMinutes = typeof row.total_minutes === 'string' ? parseFloat(row.total_minutes) : row.total_minutes;
        const minutesUsed = typeof row.minutes_used === 'string' ? parseFloat(row.minutes_used) : row.minutes_used;
        const rolledOverMinutes = typeof row.rolled_over_minutes === 'string' ? parseFloat(row.rolled_over_minutes) : row.rolled_over_minutes;
        const totalWithRollover = totalMinutes + rolledOverMinutes;
        const percentageUsed = totalWithRollover > 0 ? (minutesUsed / totalWithRollover) * 100 : 0;
        const hoursUsed = minutesUsed / 60;
        const hoursTotal = totalWithRollover / 60;

        const serviceIdKey = row.service_id ?? row.bucket_id;
        const serviceName = String(row.bucket_name || row.service_name || '');

        if (!serviceMap.has(serviceIdKey)) {
          serviceMap.set(serviceIdKey, {
            service_id: serviceIdKey,
            service_name: serviceName,
            contract_line_name: row.contract_line_name ?? '',
            covers_all_services: Boolean(row.covers_all_services),
            history: [],
          });
        }

        serviceMap.get(serviceIdKey)!.history.push({
          period_start: row.period_start.toISOString().split('T')[0],
          period_end: row.period_end.toISOString().split('T')[0],
          percentage_used: Math.round(percentageUsed * 100) / 100,
          hours_used: Math.round(hoursUsed * 100) / 100,
          hours_total: Math.round(hoursTotal * 100) / 100,
        });
      });

      return Array.from(serviceMap.values());
    });

    return result;
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`Error fetching bucket usage history in tenant ${tenant}:`, error);
    throw error;
  }
});

/**
 * This provides more detailed information than the basic getCurrentUsage function.
 *
 * @returns A promise that resolves to an array of detailed bucket usage information.
 */
export const getClientBucketUsage = withAuth(async (user, { tenant }): Promise<ClientBucketUsageResult[] | ClientPortalActionError> => {
  const { knex } = await createTenantKnex();

  try {
    const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);

      // Get user's client_id
      const userRecord = await scopedDb.table('users')
        .where({
          user_id: user.user_id,
        })
        .first();

      if (!userRecord?.contact_id) {
        throw new Error('User not associated with a contact');
      }

      const contact = await scopedDb.table('contacts')
        .where({
          contact_name_id: userRecord.contact_id,
        })
        .first();

      if (!contact?.client_id) {
        throw new Error('Contact not associated with a client');
      }

      const clientId = contact.client_id;

      const hasAccess = await hasClientBillingReadPermission(trx, user, tenant);
      if (!hasAccess || (await getPermittedBillingProfileIds(trx, tenant, user, clientId)) !== null) {
        return permissionError('Unauthorized to access billing data', 'client-portal:errors.access.billingData');
      }

      const currentDate = (await resolveTenantToday(trx, tenant)).toString();
      console.log(`Fetching bucket usage for client client ${clientId} in tenant ${tenant} as of ${currentDate}`);

      // The pool query lives in @alga-psa/reporting so this card and the client
      // service summary report quote the same purchased / used / remaining.
      const results: ClientBucketUsageResult[] = await queryClientBucketUsage(trx, tenant, clientId, currentDate);

      console.log(`Found ${results.length} active bucket plans for client client ${clientId}`);
      return results;
    });

    return result;
  } catch (error) {
    const expected = clientPortalActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    console.error(`Error fetching bucket usage in tenant ${tenant}:`, error);
    throw error;
  }
});
