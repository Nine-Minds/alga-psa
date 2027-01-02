'use server';

import type { Knex } from 'knex';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { projectReadableTicketRows } from '@alga-psa/authorization/ticketRecordAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { ghostTicketNarrowing } from '../lib/ghostUsageScope';
import { reportAccessRefusal } from '@alga-psa/reporting/catalog/assertReportAccess';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  actionError,
  permissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  queryGhostUsageReport,
  setGhostUsageReviewDisposition,
} from '../lib/ghostUsage';
import { TicketPopulationPermissionError } from '@alga-psa/shared/lib/ticketQuery/ticketPopulationScope';
import type {
  GhostUsageActionError,
  GhostUsageFilters,
  GhostUsageReportResult,
  GhostDisposition,
} from '../lib/ghostUsageTypes';

/**
 * Ghost-usage report actions (PRD §16). CE, deterministic, no AI.
 * The EE classifier actions live in server/src (D12: passed to the UI as props)
 * so this package stays free of @ee imports.
 */
/** §16.1/§16.8 — funnel + candidates + worklist. Requires inventory:read and ticket:read. */
export const getGhostUsageReport = withAuth(async (
  _user,
  { tenant: _tenant },
  _filters: GhostUsageFilters = {},
): Promise<GhostUsageReportResult | GhostUsageActionError> => {
  if (!(await hasPermission(_user, 'inventory', 'read'))) {
    return permissionError('Permission denied: inventory:read required', 'features/inventory:errors.permissions.inventoryRead');
  }
  const { knex: db } = await createTenantKnex();
  // Unlike margin and write-offs, every ghost-usage row IS a client's closed ticket, so this report
  // narrows rather than being refused: the scope's predicate goes onto the ticket root each funnel
  // count and row list is built from.
  const refused = await reportAccessRefusal(_user as IUserWithRoles, _tenant, 'inventory-ghost-usage', db);
  if (refused) return refused;
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const requestCache = new RequestLocalAuthorizationCache();
      const narrow = await ghostTicketNarrowing(trx, _tenant, _user as IUserWithRoles, requestCache);
      return queryGhostUsageReport(trx, _tenant, _filters, 500, narrow, (rows) =>
        projectReadableTicketRows(trx, _tenant, _user, rows, requestCache, ['ai_reason']),
      );
    });
  } catch (error) {
    if (error instanceof TicketPopulationPermissionError) return permissionError(error.message);
    throw error;
  }
});

/** §17.6 — human disposition on a review row. Requires inventory:update. */
export const setGhostUsageDisposition = withAuth(async (
  _user,
  { tenant: _tenant },
  _input: { review_id: string; disposition: GhostDisposition },
): Promise<void | GhostUsageActionError> => {
  if (!(await hasPermission(_user, 'inventory', 'update'))) {
    return permissionError('Permission denied: inventory:update required', 'features/inventory:errors.permissions.inventoryUpdate');
  }
  const { knex: db } = await createTenantKnex();
  try {
    return await withTransaction(db, async (trx: Knex.Transaction) => {
      const narrow = await ghostTicketNarrowing(trx, _tenant, _user);
      const updated = await setGhostUsageReviewDisposition(
        trx,
        _tenant,
        _user.user_id,
        _input.review_id,
        _input.disposition,
        narrow,
      );
      if (!updated) {
        return actionError('Review not found. It may have already been updated. Refresh and try again.', 'features/inventory:errors.ghostUsage.reviewNotFound');
      }
    });
  } catch (error) {
    if (error instanceof TicketPopulationPermissionError) return permissionError(error.message);
    throw error;
  }
});

export type {
  GhostUsageActionError,
  GhostUsageFilters,
  GhostUsageReportResult,
  GhostUsageCandidateRow,
  GhostUsageFunnel,
  GhostUsageAiStatus,
  GhostDisposition,
  GhostClassificationVerdict,
  GhostRunResult,
} from '../lib/ghostUsageTypes';
