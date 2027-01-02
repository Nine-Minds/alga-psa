'use server';

import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { getEligibleContractLines } from '../lib/contractLineDisambiguation';
import {
  resolveDefaultTimeEntryService,
  type DefaultTimeEntryServiceSource,
  type ResolvedDefaultTimeEntryService,
} from '../lib/timeEntryServiceDefaults';
import { fetchTimeEntryServiceScope, toTimeEntryServiceScopeFlags, type TimeEntryServiceScopeFlags } from '../lib/timeEntryServiceScope';
import {
  timeSheetActionErrorFrom,
  type TimeSheetActionError,
} from './timeSheetActionErrors';

interface ResolveDefaultTicketTimeEntryServiceParams {
  /** Explicit client scope; when omitted it is resolved from the ticket. */
  clientId?: string;
  /** Ticket id used to resolve the client when `clientId` is not supplied. */
  workItemId?: string;
  workItemType?: string;
  /** Entry date used for contract eligibility; defaults to now. */
  effectiveDate?: string | Date;
  /** Return picker coverage alongside the default without a second billing lookup. */
  includeServiceScope?: boolean;
}

type TicketTimeEntryServiceDefaults = ResolvedDefaultTimeEntryService & { serviceScope?: TimeEntryServiceScopeFlags };

/**
 * Resolve the default service for a new ticket time entry.
 *
 * Cascade (first match wins): the client's own coverage beats configured
 * preferences — the first service covered by a drawable hour block (FIFO
 * purchase order — blocks cover time not on any contract, so their scope
 * stands on its own), then the first service on a billable hourly contract
 * line. Only when neither applies do the configured defaults run: client
 * `client_billing_settings.default_time_entry_service_id`, then tenant
 * `default_billing_settings.default_time_entry_service_id`. A candidate is
 * only used when it still exists in the service catalog as an active hourly
 * service; configured defaults additionally must be applicable to the client
 * under the existing contract-line eligibility rules. When nothing validates,
 * `serviceId` is null and the caller leaves the entry's service empty
 * (unchanged required-field behavior).
 */
export const resolveDefaultTicketTimeEntryService = withAuth(async (
  user,
  { tenant },
  params: ResolveDefaultTicketTimeEntryServiceParams
): Promise<TicketTimeEntryServiceDefaults | TimeSheetActionError> => {
  try {
    const { knex } = await createTenantKnex();
    const scopedDb = tenantDb(knex, tenant) as any;

    if (!await hasPermission(user, 'time_entry', 'read', knex)) {
      throw new Error('Permission denied: Cannot read default time entry service');
    }

    let clientId = params?.clientId ?? null;
    if (!clientId && params?.workItemId && params?.workItemType === 'ticket') {
      const ticket = await scopedDb.table('tickets')
        .where({ ticket_id: params.workItemId })
        .first('client_id');
      clientId = ticket?.client_id ?? null;
    }
    if (!clientId) {
      return { serviceId: null, source: null };
    }

    const [clientSettings, tenantSettings] = await Promise.all([
      scopedDb.table('client_billing_settings')
        .where({ client_id: clientId })
        .first('default_time_entry_service_id'),
      scopedDb.table('default_billing_settings')
        .first('default_time_entry_service_id'),
    ]);

    const scope = await fetchTimeEntryServiceScope({ knex, tenant, clientId });

    const resolved = await resolveDefaultTimeEntryService({
      clientDefaultServiceId: clientSettings?.default_time_entry_service_id ?? null,
      tenantDefaultServiceId: tenantSettings?.default_time_entry_service_id ?? null,
      scopedCandidateServiceIds: scope.orderedCandidateServiceIds,
      validate: async (serviceId, source: DefaultTimeEntryServiceSource) => {
        // Same source the time-entry selector uses: an hourly service item.
        const service = await scopedDb.table('service_catalog')
          .where({
            service_id: serviceId,
            item_kind: 'service',
            billing_method: 'hourly',
            is_active: true,
          })
          .first('service_id');
        if (!service) {
          return false;
        }

        // A scoped candidate is already proven applicable to the client (it
        // comes from one of their drawable hour blocks or hourly contract
        // lines), so the contract-line rule is only re-checked for the
        // configured defaults as before.
        if (source === 'scope') {
          return true;
        }

        const eligibleContractLines = await getEligibleContractLines(
          knex,
          tenant,
          clientId,
          serviceId,
          params.effectiveDate
        );
        return eligibleContractLines.length > 0;
      },
    });
    return params.includeServiceScope ? { ...resolved, serviceScope: toTimeEntryServiceScopeFlags(scope) } : resolved;
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
