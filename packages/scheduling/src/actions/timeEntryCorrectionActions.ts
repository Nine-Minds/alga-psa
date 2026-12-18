'use server';

import { withAuth } from '@alga-psa/auth';
import { auditLog, createTenantKnex, tenantDb, truncateToMinute } from '@alga-psa/db';
import { toPlainDate } from '@alga-psa/core';
import type { ITimeEntry, ITimePeriodView, IUser } from '@alga-psa/types';
import { actionError } from '@alga-psa/ui/lib/errorHandling';
import { validateData } from '@alga-psa/validation';
import { assertPsaOnlyTenantAccess } from '@shared/services/productAccessGuard';
import { formatISO } from 'date-fns';
import type { Knex } from 'knex';
import { z } from 'zod';
import { assertTimeEntryWorkItemAccess, authorizeTimeEntryMutation } from '../lib/timeEntryAuthorization';
import { resolveFullTimeEntryReadScope, resolveTimeEntryReadScope } from '../lib/timeEntryAuthorizationSql';
import {
  isCorrectableTimeEntryStatus,
  MAX_TIME_ENTRY_CORRECTION_REASON_LENGTH,
  type TimeEntryCorrectionSurface,
} from '../lib/timeEntryCorrection';
import { canEditOtherTimeEntries } from '../lib/timeEntryCorrectionAccess';
import { persistTimeEntry, publishPersistedTimeEntryEvents } from '../lib/timeEntryWriteCore';
import { assertCanActOnBehalf, assertCanApproveSubject } from './timeEntryDelegationAuth';
import { saveTimeEntryParamsSchema, type SaveTimeEntryParams } from './timeEntrySchemas';
import { fetchTimeEntriesForTicketCore } from './timeEntryTicketActions';
import { timeSheetActionErrorFrom, TimeSheetResolutionError } from './timeSheetActionErrors';

const surfaceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ticket'), ticketId: z.string().guid() }),
  z.object({ kind: z.literal('approval'), sheetId: z.string().guid() }),
]);
const entryIdSchema = z.string().guid();
const reasonSchema = z.string().trim().min(1).max(MAX_TIME_ENTRY_CORRECTION_REASON_LENGTH);
const correctedFields = [
  'start_time', 'end_time', 'work_date', 'work_timezone', 'notes', 'billable_duration',
  'service_id', 'tax_region', 'tax_rate_id', 'contract_line_id', 'contract_line_source',
] as const satisfies readonly (keyof ITimeEntry)[];

type CorrectionFields = Pick<ITimeEntry,
  'start_time' | 'end_time' | 'notes' | 'billable_duration' | 'service_id' | 'tax_region' | 'tax_rate_id' | 'contract_line_id'>;
type CorrectionRow = ITimeEntry & { invoiced: boolean; billing_mode: string };

function assertEditable(entry: CorrectionRow, sheetStatus: unknown) {
  if (entry.invoiced) throw new Error('This time entry has already been invoiced and cannot be modified.');
  if (!isCorrectableTimeEntryStatus(entry.approval_status) || !isCorrectableTimeEntryStatus(sheetStatus)) {
    throw new TimeSheetResolutionError('Locked time-entry correction', actionError(
      'Only open or submitted time entries can be corrected.',
      'msp/time-entry:correction.locked',
    ));
  }
}

async function loadCorrectionTarget(
  conn: Knex,
  tenant: string,
  user: IUser,
  surface: TimeEntryCorrectionSurface,
  entryId: string,
  lock: boolean,
) {
  if (!await canEditOtherTimeEntries(conn, tenant, user, surface.kind)) {
    throw new Error('Permission denied: Cannot correct other users’ time entries');
  }

  const db = tenantDb(conn, tenant);
  const readScope = await resolveTimeEntryReadScope(conn, tenant, user);
  const entryQuery = db.table<CorrectionRow>('time_entries').where('time_entries.entry_id', entryId);
  readScope.apply(entryQuery);
  if (surface.kind === 'ticket') {
    entryQuery.where({ work_item_type: 'ticket', work_item_id: surface.ticketId });
  } else {
    entryQuery.where({ time_sheet_id: surface.sheetId });
  }
  const initial = await entryQuery.clone().first();
  if (!initial?.time_sheet_id || initial.user_id === user.user_id || initial.billing_mode === 'operational') {
    throw new Error('Time entry not found');
  }
  if (surface.kind === 'ticket') {
    // Ticket lists expose managed entries, not everything a sheet-wide reader can see.
    const visible = await fetchTimeEntriesForTicketCore(user, tenant, conn, surface.ticketId, { correctionTargetId: entryId });
    if (visible.entries.length !== 1) throw new Error('Time entry not found');
    await assertCanActOnBehalf(user, tenant, initial.user_id, conn);
  } else {
    await assertCanApproveSubject(user, tenant, initial.user_id, conn);
  }

  const sheetQuery = db.table('time_sheets').where({ id: initial.time_sheet_id });
  // Approval and entry writes lock the sheet first. Follow that order, then re-read the entry
  // under lock so an approval, invoice, or reassignment cannot race the edit or its audit snapshot.
  const sheet = await (lock ? sheetQuery.forUpdate() : sheetQuery).first('id', 'user_id', 'approval_status', 'period_id');
  const entry = lock ? await entryQuery.forUpdate().first() : initial;
  if (!sheet || !entry || entry.time_sheet_id !== sheet.id || entry.user_id !== initial.user_id
    || entry.user_id !== sheet.user_id || entry.billing_mode === 'operational') {
    throw new Error('Time entry not found');
  }
  assertEditable(entry, sheet.approval_status);

  const fullReadScope = await resolveFullTimeEntryReadScope(conn, tenant, user);
  const visibility = await fullReadScope.authorizeRecord(conn, entry);
  if (!visibility.allowed || visibility.redactedFields.length) throw new Error('Time entry not found');

  const subject = { tenant, user, workItemType: entry.work_item_type, workItemId: entry.work_item_id };
  await assertTimeEntryWorkItemAccess(conn, subject);
  const decision = await authorizeTimeEntryMutation(conn, { ...subject, ownerUserId: entry.user_id, entryId, action: 'update' });
  if (!decision.allowed) throw new Error('Permission denied: Cannot update time entry');

  return { entry, sheet };
}

export const loadTimeEntryCorrection = withAuth(async (
  user, { tenant }, surface: TimeEntryCorrectionSurface, entryId: string,
) => {
  try {
    await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'scheduling_time_actions');
    const { knex } = await createTenantKnex();
    const { entry, sheet } = await loadCorrectionTarget(
      knex, tenant, user, validateData(surfaceSchema, surface), validateData(entryIdSchema, entryId), false,
    );
    const period = await tenantDb(knex, tenant).table('time_periods').where({ period_id: sheet.period_id })
      .first('period_id', 'start_date', 'end_date');
    if (!period) throw new Error('Time sheet not found: missing time period');
    const timePeriod: ITimePeriodView = {
      tenant,
      period_id: period.period_id,
      start_date: toPlainDate(period.start_date).toString(),
      end_date: toPlainDate(period.end_date).toString(),
    };
    const {
      work_item_id, work_item_type, user_id, time_sheet_id, approval_status, work_timezone,
      billable_duration, notes, service_id, tax_region, tax_rate_id, contract_line_id, contract_line_source,
    } = entry;
    return {
      timePeriod,
      entry: {
        tenant, entry_id: entryId, work_item_id: work_item_id ?? '', work_item_type, user_id, time_sheet_id,
        approval_status, work_timezone, billable_duration, notes: notes ?? '', service_id, tax_region, tax_rate_id,
        contract_line_id, contract_line_source, start_time: formatISO(entry.start_time), end_time: formatISO(entry.end_time),
        created_at: formatISO(entry.created_at), updated_at: formatISO(entry.updated_at),
      } satisfies ITimeEntry,
    };
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const correctTimeEntry = withAuth(async (
  user, { tenant }, surface: TimeEntryCorrectionSurface, entryId: string, changes: CorrectionFields, reason: string,
) => {
  try {
    const parsedReason = reasonSchema.safeParse(reason);
    if (!parsedReason.success) return actionError(
      `Enter a reason for the correction (up to ${MAX_TIME_ENTRY_CORRECTION_REASON_LENGTH} characters).`,
      'msp/time-entry:correction.reasonRequired',
    );
    const parsedSurface = validateData(surfaceSchema, surface);
    const parsedEntryId = validateData(entryIdSchema, entryId);
    await assertPsaOnlyTenantAccess({ tenantId: tenant, userId: user.user_id }, 'scheduling_time_actions');
    const { knex } = await createTenantKnex();
    const persisted = await knex.transaction(async (trx) => {
      const { entry } = await loadCorrectionTarget(trx, tenant, user, parsedSurface, parsedEntryId, true);
      const validated = validateData<SaveTimeEntryParams>(saveTimeEntryParamsSchema, {
        entry_id: parsedEntryId,
        work_item_id: entry.work_item_id ?? '',
        work_item_type: entry.work_item_type,
        time_sheet_id: entry.time_sheet_id,
        user_id: entry.user_id,
        created_at: formatISO(entry.created_at),
        updated_at: formatISO(entry.updated_at),
        start_time: changes.start_time,
        end_time: changes.end_time,
        billable_duration: changes.billable_duration,
        notes: changes.notes,
        service_id: changes.service_id,
        tax_region: changes.tax_region,
        tax_rate_id: changes.tax_rate_id,
        contract_line_id: changes.contract_line_id,
      });
      if (truncateToMinute(validated.end_time).getTime() <= truncateToMinute(validated.start_time).getTime()) {
        throw new TimeSheetResolutionError('Invalid corrected time span', actionError(
          'End time must be after start time.',
          'msp/time-entry:correction.invalidSpan',
        ));
      }
      const result = await persistTimeEntry(trx, { tenant, actor: user, entry: validated, auditedCorrection: true });
      const changedData: Record<string, unknown> = {};
      for (const field of correctedFields) {
        const before = entry[field] ?? null;
        const after = result.entry[field] ?? null;
        const equal = field === 'start_time' || field === 'end_time'
          ? new Date(String(before)).getTime() === new Date(String(after)).getTime()
          : field === 'work_date' && entry.work_date && result.entry.work_date
            ? toPlainDate(entry.work_date).equals(toPlainDate(result.entry.work_date))
            : before === after;
        if (!equal) changedData[field] = { before, after };
      }
      await auditLog(trx, {
        tenant, userId: user.user_id, tableName: 'time_entries', recordId: parsedEntryId,
        operation: 'UPDATE', changedData,
        details: { owner_user_id: entry.user_id, reason: parsedReason.data, surface: parsedSurface.kind },
      });
      return result;
    });
    await publishPersistedTimeEntryEvents(persisted);
    const { start_time, end_time, work_date, notes, billable_duration } = persisted.entry;
    return {
      start_time: formatISO(start_time), end_time: formatISO(end_time),
      work_date: work_date ? toPlainDate(work_date).toString() : undefined, notes, billable_duration,
    };
  } catch (error) {
    const expected = timeSheetActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
