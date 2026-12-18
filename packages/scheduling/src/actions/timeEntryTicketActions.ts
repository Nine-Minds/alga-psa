'use server';

import type { Knex } from 'knex';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { formatISO } from 'date-fns';
import { workedMinutes } from '@alga-psa/core';
import { billableMinutesOf, operationalTimeEntriesOnly } from '@alga-psa/types';
import { resolveSeatViewerOperationalOnly } from '@alga-psa/shared/lib/humanWork/seatTimeScope';
import type {
  IUser,
  TimeSheetStatus,
  TicketTimeEntrySummaryEntry,
  TicketTimeEntriesSummary,
} from '@alga-psa/types';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  createAuthorizationKernel,
  type AuthorizationSubject,
} from '@alga-psa/authorization/kernel';
import { resolveBundleNarrowingRulesForEvaluation } from '@alga-psa/authorization/bundles/service';
import { resolveManagedSubjectUserIds } from './timeEntryDelegationAuth';
import { tableHasColumn, resolveViaPrincipalNames } from '@alga-psa/shared/lib/viaPrincipal/viaPrincipalNames';
import { assertPsaOnlyTenantAccess, ProductAccessError } from '@shared/services/productAccessGuard';
import { delegateToTimeSource } from '../lib/timeSource';
import { resolveTimeEntryReadScope } from '../lib/timeEntryAuthorizationSql';
import { canEditOtherTimeEntries } from '../lib/timeEntryCorrectionAccess';
import { isCorrectableTimeEntryStatus } from '../lib/timeEntryCorrection';
import {
  timeSheetActionErrorFrom,
  type TimeSheetActionError,
} from './timeSheetActionErrors';

interface RawRow {
  entry_id: string;
  user_id: string;
  user_name: string | null;
  start_time: Date;
  end_time: Date;
  work_date: Date | string | null;
  billable_duration: number | string | null;
  billing_mode: string | null;
  notes: string | null;
  approval_status: TimeSheetStatus;
  service_id: string | null;
  service_name: string | null;
  invoiced?: boolean | null;
  sheet_status?: TimeSheetStatus | null;
  sheet_user_id?: string | null;
}

function normalizeWorkDate(value: Date | string | null): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value.slice(0, 10);
}

function redactEntry(
  entry: TicketTimeEntrySummaryEntry,
  redactedFields: string[],
): TicketTimeEntrySummaryEntry {
  if (redactedFields.length === 0) return entry;
  const next = { ...entry };
  for (const field of redactedFields) {
    if (field in next) {
      (next as Record<string, unknown>)[field] = null;
    }
  }
  return next;
}

/**
 * Core logic shared between the session-bound server action and the API controller.
 * Callers must have already authenticated the user and resolved the tenant context.
 */
export async function fetchTimeEntriesForTicketCore(
  user: IUser,
  tenant: string,
  db: Knex,
  ticketId: string,
  options?: { includeCorrectionEligibility?: boolean; correctionTargetId?: string },
): Promise<TicketTimeEntriesSummary> {
  if (!ticketId) {
    throw new Error('Ticket ID is required');
  }

  if (!await hasPermission(user, 'time_entry', 'read', db)) {
    throw new Error('Permission denied: Cannot read time entries');
  }

  const scopedDb = tenantDb(db, tenant);
  // Entries of clients the reader may not see are not entries they can read: they are neither listed nor counted.
  const readScope = await resolveTimeEntryReadScope(db, tenant, user);
  const query = scopedDb.table('time_entries');
  readScope.apply(query);
  if (options?.correctionTargetId) query.where('time_entries.entry_id', options.correctionTargetId);
  // A seat technician sees operational time only: the MSP's commercial entries are not read, so no entry, total or count can carry them.
  if (await resolveSeatViewerOperationalOnly(db, tenant, user, ticketId)) operationalTimeEntriesOnly(query);
  scopedDb.tenantJoin(query, 'users', 'time_entries.user_id', 'users.user_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'service_catalog', 'time_entries.service_id', 'service_catalog.service_id', { type: 'left' });
  const includeCorrection = options?.includeCorrectionEligibility && await canEditOtherTimeEntries(db, tenant, user, 'ticket');
  if (includeCorrection) {
    scopedDb.tenantJoin(query, 'time_sheets', 'time_entries.time_sheet_id', 'time_sheets.id', { type: 'left' });
    query.select('time_entries.invoiced', 'time_sheets.approval_status as sheet_status', 'time_sheets.user_id as sheet_user_id');
  }

  const rows: RawRow[] = await query
    .where({
      'time_entries.work_item_type': 'ticket',
      'time_entries.work_item_id': ticketId,
    })
    .orderBy('time_entries.start_time', 'desc')
    .select(
      'time_entries.entry_id',
      'time_entries.user_id',
      'time_entries.start_time',
      'time_entries.end_time',
      'time_entries.work_date',
      'time_entries.billable_duration',
      'time_entries.billing_mode',
      'time_entries.notes',
      'time_entries.approval_status',
      'time_entries.service_id',
      'service_catalog.service_name',
      db.raw(`TRIM(CONCAT_WS(' ', NULLIF(users.first_name, ''), NULLIF(users.last_name, ''))) AS user_name`),
    );

  // The via-principal column exists only in the EE schema; names resolve to display text, never ids.
  const viaNames = new Map<string, string>();
  if (rows.length > 0 && (await tableHasColumn(db, 'time_entries', 'created_via_principal_id'))) {
    const viaRows = (await scopedDb
      .table('time_entries')
      .whereIn('entry_id', rows.map((row) => row.entry_id))
      .whereNotNull('created_via_principal_id')
      .select('entry_id', 'created_via_principal_id')) as Array<{ entry_id: string; created_via_principal_id: string }>;
    const principalNames = await resolveViaPrincipalNames(db, tenant, viaRows.map((r) => r.created_via_principal_id));
    for (const viaRow of viaRows) {
      const name = principalNames.get(viaRow.created_via_principal_id);
      if (name) viaNames.set(viaRow.entry_id, name);
    }
  }

  const managedUserIds = await resolveManagedSubjectUserIds(db, tenant, user);

  // LEVERAGE: pattern authorization-subject-resolution — time-entry ticket reads hand-build a subject with no roles or teams; the shared resolver (packages/authorization/src/subject) already builds this subject, and S2 left this site to its own slice.
  const subject: AuthorizationSubject = {
    tenant,
    userId: user.user_id,
    userType: user.user_type,
    clientId: user.clientId ?? null,
    roleIds: [],
    teamIds: [],
    managedUserIds,
    portfolioClientIds: user.clientId ? [user.clientId] : [],
  };

  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules: [{ template: 'own_or_managed' }],
    }),
    bundleProvider: new BundleAuthorizationKernelProvider({
      resolveRules: async (input) => resolveBundleNarrowingRulesForEvaluation(db, input),
    }),
    rbacEvaluator: async () => true,
  });

  const requestCache = new RequestLocalAuthorizationCache();

  const visible: TicketTimeEntrySummaryEntry[] = [];
  let ownTotal = 0;
  let ownCount = 0;
  let othersTotal = 0;
  let othersCount = 0;
  let othersVisibleTotal = 0;
  let othersVisibleCount = 0;

  for (const row of rows) {
    const isOwn = row.user_id === user.user_id;
    // Billing value stays on the entry; totals below are worked time.
    const minutes = billableMinutesOf(row);
    const worked = workedMinutes(row);

    if (isOwn) {
      ownTotal += worked;
      ownCount += 1;
    } else {
      othersTotal += worked;
      othersCount += 1;
    }

    const decision = isOwn
      ? { allowed: true, redactedFields: [] as string[] }
      : await kernel.authorizeResource({
          subject,
          resource: { type: 'time_entry', action: 'read' },
          record: {
            id: row.entry_id,
            ownerUserId: row.user_id,
            assignedUserIds: [row.user_id],
          },
          requestCache,
          knex: db,
        });

    if (!decision.allowed || (options?.correctionTargetId && decision.redactedFields.length > 0)) {
      continue;
    }

    const entry: TicketTimeEntrySummaryEntry = {
      entry_id: row.entry_id,
      user_id: row.user_id,
      user_name: row.user_name?.trim() || null,
      start_time: formatISO(row.start_time),
      end_time: formatISO(row.end_time),
      work_date: normalizeWorkDate(row.work_date),
      billable_duration: minutes,
      notes: row.notes,
      approval_status: row.approval_status,
      service_id: row.service_id,
      service_name: row.service_name,
      is_own: isOwn,
      ...(includeCorrection && !isOwn && !decision.redactedFields.length
        && row.billing_mode !== 'operational' && !row.invoiced
        && row.sheet_user_id === row.user_id
        && isCorrectableTimeEntryStatus(row.sheet_status) && isCorrectableTimeEntryStatus(row.approval_status)
        ? { can_correct: true } : {}),
      ...(viaNames.has(row.entry_id) ? { via_principal_name: viaNames.get(row.entry_id) } : {}),
    };

    visible.push(redactEntry(entry, decision.redactedFields));

    if (!isOwn) {
      othersVisibleTotal += worked;
      othersVisibleCount += 1;
    }
  }

  const othersHiddenCount = othersCount - othersVisibleCount;
  const othersHiddenTotal = othersTotal - othersVisibleTotal;

  return {
    entries: visible,
    ownTotalMinutes: ownTotal,
    ownEntryCount: ownCount,
    othersTotalMinutes: othersTotal,
    othersEntryCount: othersCount,
    othersVisibleMinutes: othersVisibleTotal,
    othersVisibleCount,
    othersHiddenMinutes: othersHiddenTotal,
    othersHiddenCount,
    totalMinutes: ownTotal + othersTotal,
  };
}

export const fetchTimeEntriesForTicket = withAuth(async (
  user,
  { tenant },
  ticketId: string,
): Promise<TicketTimeEntriesSummary | TimeSheetActionError> => {
  try {
    // OWNERSHIP CROSSING (L6a2 -> L6a1): when the tenant-level product guard denies, a registered time source may still serve
    // this tenant for this ticket. The seam is asked ONLY after a denial, so a psa tenant (and any empty registry) costs nothing
    // extra, and when the source does not serve it the ORIGINAL error is rethrown untouched (same class, message, capability).
    // LEVERAGE: friction product-guard-not-time-source-aware — assertPsaOnlyTenantAccess knows nothing about time sources; the guard should consult the registry itself.
    try {
      await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'scheduling_time_actions');
    } catch (denied) {
      if (!(denied instanceof ProductAccessError)) throw denied;
      const served = await delegateToTimeSource({ tenant, userId: user.user_id, workItemType: 'ticket', workItemId: ticketId },
        (source, ctx) => source.work.servesWorkItem(ctx, 'ticket', ticketId));
      if (!(served.handled && served.value === true)) throw denied;
    }
    const { knex: db } = await createTenantKnex();
    return fetchTimeEntriesForTicketCore(user, tenant, db, ticketId, { includeCorrectionEligibility: true });
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
