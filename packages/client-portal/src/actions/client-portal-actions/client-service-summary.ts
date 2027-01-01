'use server';

/**
 * The client portal side of the client service summary.
 *
 * Never takes a client id: the client is resolved from the signed-in contact,
 * so a user of client A cannot ask for client B however the call is shaped.
 * Three independent things have to be true before any number is returned:
 *   1. the portal role holds `service_summary_report:read` (a client-only permission —
 *      `reports:read` stays MSP-only, see the catalog entry),
 *   2. the MSP offers the portal's Reports section and switched this report on
 *      (off by default),
 *   3. the tenant's tier includes the feature.
 * Beyond that each section carries its own gate, and a contact who only sees
 * their own tickets gets no client-wide ticket, SLA or satisfaction figures.
 * The figures that are returned are built through the contact's visibility
 * context, so a board their visibility group hides is absent from the counts
 * exactly as it is absent from the portal's ticket list.
 */

import { createTenantKnex, resolveEffectiveTimeZone, localDateForInstant, tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { hasPermission, withAuth, type AuthContext } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { isClientUserType, TIER_FEATURES } from '@alga-psa/types';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';
import { assertTenantTierAccess } from '@alga-psa/licensing';
import { actionError, permissionError, CodedError } from '@alga-psa/ui/lib/errorHandling';
import {
  buildClientServiceSummary,
  type ClientServiceSummary,
  type ClientServiceSummaryOmission,
  type ClientServiceSummarySection,
} from '@alga-psa/reporting/actions/report-actions/clientServiceSummary';
import {
  clampReportRangeToToday,
  REPORT_RANGE_PROBLEMS,
  ReportRangeError,
  resolveReportRange,
  type ReportRangeInput,
} from '@alga-psa/reporting/actions/reportRange';
import { getClientContactVisibilityContext } from './visibilityResolver';
import { clientPortalActionErrorFrom, type ClientPortalActionError } from './clientPortalActionErrors';
import { hasClientProjectReadPermission } from './clientProjectPermissions';
import { getPermittedBillingProfileIds } from './clientBillingProfileAccess';
import { hasClientBillingReadPermission } from './clientBillingPermissions';
import { clientPortalReportEnabled } from '../../lib/clientPortalFeatureSettings';
import { getClientPortalFeatureSettingsForTenant } from '../../lib/clientPortalFeatureSettingsDb';

export type { ClientServiceSummary } from '@alga-psa/reporting/actions/report-actions/clientServiceSummary';

export const getClientPortalServiceSummary = withAuth(async (
  user: IUserWithRoles,
  { tenant }: AuthContext,
  rangeInput?: ReportRangeInput,
): Promise<ClientServiceSummary | ClientPortalActionError> => {
  try {
    if (!isClientUserType(user.user_type)) {
      return permissionError('Unauthorized: Invalid user type for client portal', 'client-portal:errors.access.unauthorized');
    }
    if (!user.contact_id) {
      return permissionError('Unauthorized: Contact information not found', 'client-portal:errors.account.userNotLinkedToContact');
    }

    const requestedWindow = resolveReportRange(rangeInput);
    const { knex } = await createTenantKnex();

    // The portal's own report permission. Enforced here and not merely in the
    // nav, so a hand-made call is refused too.
    if (!(await hasPermission(user, 'service_summary_report', 'read', knex))) {
      return permissionError(
        'Unauthorized to view client portal reports',
        'client-portal:errors.access.reports',
      );
    }

    const notAvailable = () => permissionError(
      'This report is not available in your portal',
      'client-portal:errors.access.reportDisabled',
    );

    try {
      await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'client_service_summary');
    } catch {
      return notAvailable();
    }

    // Tier is asserted in the action, not just where the nav is drawn. A plan
    // that does not include the report reads to the client exactly like a
    // report the MSP switched off: what their MSP pays for is not their
    // business, and the nav hides the section either way.
    try {
      await assertTenantTierAccess(tenant, TIER_FEATURES.CLIENT_SERVICE_SUMMARY);
    } catch (error) {
      const candidate = error as { name?: string; code?: string };
      if (candidate?.name !== 'TierAccessError' && candidate?.code !== 'TIER_ACCESS_DENIED') {
        throw error;
      }
      return notAvailable();
    }

    const featureSettings = await getClientPortalFeatureSettingsForTenant(knex, tenant);
    if (!clientPortalReportEnabled(featureSettings, 'serviceSummaryEnabled')) {
      return notAvailable();
    }

    const timeZone = requestedWindow.range
      ? await resolveEffectiveTimeZone(knex, tenant, user.user_id)
      : 'UTC';
    const reportWindow = requestedWindow.range
      ? clampReportRangeToToday(requestedWindow, localDateForInstant(new Date(), timeZone).toString())
      : requestedWindow;

    // Who the caller is and what they may read is resolved in one transaction;
    // the report itself is then built on the pool, so a long read never holds
    // the access transaction (and its connection) open behind it.
    const access = await withTransaction(knex, async (trx: Knex.Transaction) => {
      const scopedDb = tenantDb(trx, tenant);
      const contact = await scopedDb.table('contacts')
        .where({ contact_name_id: user.contact_id })
        .select('client_id')
        .first();
      if (!contact?.client_id) {
        throw new CodedError('Unauthorized: Client information not found', 'UNAUTHORIZED', 'client-portal:errors.account.contactNotLinkedToClient');
      }

      const visibility = await getClientContactVisibilityContext(trx, tenant, user.contact_id as string);
      const [canReadTickets, canReadBilling, canReadProjects] = await Promise.all([
        hasPermission(user, 'ticket', 'read', trx),
        hasClientBillingReadPermission(trx, user, tenant),
        hasClientProjectReadPermission(trx, user, tenant),
      ]);

      // Time entries and allowance pools cannot reliably be attributed to
      // individual profiles. Never expose client totals to a restricted user.
      const restrictedBilling = canReadBilling && featureSettings.serviceSummaryHoursEnabled
        && (await getPermittedBillingProfileIds(trx, tenant, user, contact.client_id)) !== null;

      return {
        restrictedBilling,
        clientId: contact.client_id as string,
        visibility,
        canReadTickets,
        canReadBilling,
        canReadProjects,
      };
    });

    const { clientId, visibility, canReadTickets, canReadBilling, canReadProjects } = access;
    const seesWholeClientTickets = visibility.effectiveTicketScope === 'client';
    const seesWholeClientProjects = visibility.effectiveProjectScope === 'client';

    const sections: ClientServiceSummarySection[] = [];
    const omitted: ClientServiceSummaryOmission[] = [];
    const include = (
      section: ClientServiceSummarySection,
      allowed: boolean,
      reason: ClientServiceSummaryOmission['reason'],
    ) => {
      if (allowed) sections.push(section);
      else omitted.push({ section, reason });
    };

    // A contact scoped to their own tickets must not read client-wide ticket
    // counts through a report; the permission gate comes first so the reason
    // the surface shows is the honest one.
    if (!canReadTickets) {
      omitted.push({ section: 'tickets', reason: 'permission' });
      omitted.push({ section: 'sla', reason: 'permission' });
      omitted.push({ section: 'csat', reason: 'permission' });
    } else if (!seesWholeClientTickets) {
      omitted.push({ section: 'tickets', reason: 'scope' });
      omitted.push({ section: 'sla', reason: 'scope' });
      omitted.push({ section: 'csat', reason: 'scope' });
    } else {
      sections.push('tickets');
      include('sla', featureSettings.serviceSummarySlaEnabled, 'setting');
      // The builder limits portal satisfaction to ticket surveys; project
      // surveys have separate visibility and are not part of this aggregate.
      sections.push('csat');
    }

    const hoursExposed = canReadBilling && featureSettings.serviceSummaryHoursEnabled && !access.restrictedBilling;
    const hoursReason: ClientServiceSummaryOmission['reason'] = !canReadBilling ? 'permission' : access.restrictedBilling ? 'scope' : 'setting';
    include('hours', hoursExposed, hoursReason);
    include('buckets', hoursExposed, hoursReason);

    include(
      'projects',
      canReadProjects && seesWholeClientProjects,
      canReadProjects ? 'scope' : 'permission',
    );

    return await buildClientServiceSummary(knex, tenant, clientId, reportWindow, timeZone, {
      sections,
      omitted,
      // Portal surfaces carry aggregates and the fields portal pages already
      // show; no per-ticket rows, no hours-vs-estimate, no internal detail.
      detail: false,
      // Client scope is not the whole rule: a visibility group also decides
      // which boards the portal exposes, so the ticket, SLA and satisfaction
      // figures are built through the same predicate the portal's ticket list
      // uses rather than from `client_id` alone.
      ticketVisibility: visibility,
    });
  } catch (error) {
    if (error instanceof ReportRangeError) {
      const { message, key, params } = REPORT_RANGE_PROBLEMS[error.problem];
      return actionError(message, `msp/reports:${key}`, params);
    }
    const expected = clientPortalActionErrorFrom(error);
    if (expected) return expected;
    console.error(`Error building client portal service summary in tenant ${tenant}:`, error);
    throw error;
  }
});
