'use server';

/**
 * CRUD for scheduled report delivery.
 *
 * Three gates stack on every write, and all three have to pass:
 *   1. the `reports` RBAC verb for the operation (create / update / delete);
 *   2. `checkScheduledReportAccess` for the caller AND for every internal
 *      recipient — a recipient is mailed a document rendered with the owner's
 *      access, so being an active user is not enough;
 *   3. for anything that touches an existing row, the management rule: its
 *      owner or an MSP Admin, nobody else. An edit never transfers ownership,
 *      so a schedule cannot be used to borrow someone's access.
 *
 * Reads need `reports:read` and are filtered the same way: a caller who may not
 * see a report may not list, open or inspect the runs of its schedules either.
 */
import { hasPermission, withAuth } from '@alga-psa/auth';
import { createTenantKnex, getUserWithRoles, resolveEffectiveTimeZone, tenantDb } from '@alga-psa/db';
import { dedupeStandardCategoriesForFilter } from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import { enqueueImmediateJob } from '@alga-psa/core/jobEnqueue';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { findSchedulableReport, permitsContactRecipients } from '../lib/schedulable/catalog';
import { REPORT_SCHEDULE_SEND_JOB } from '../lib/schedulable/jobNames';
import { resolveTenantEntitlement } from '../lib/schedulable/entitlement';
import { canManageSchedule } from '../lib/schedulable/manageRights';
import { reportMessage } from '../lib/schedulable/messages';
import { computeNextRunAfterDispatch, computeNextRunAt, isSameCadence } from '../lib/schedulable/nextRun';
import {
  listClientContactOptions,
  listEligibleUserRecipients,
  qualifyRecipients,
} from '../lib/schedulable/recipients';
import {
  checkScheduledReportAccess,
  createReportAccessCaches,
  type ReportAccessRefusal,
} from '../lib/schedulable/reportAccess';
import {
  deleteScheduleRow,
  findScheduleRow,
  insertScheduleRow,
  latestRunWarnings,
  listRunsForSchedule,
  listScheduleRows,
  mapScheduleRow,
  recoverFailedScheduleEnqueue,
  setSchedulePaused,
  updateScheduleRow,
  type ReportScheduleRow,
} from '../lib/schedulable/store';
import {
  parseScheduleInput,
  RECIPIENT_REFUSAL_LABELS,
  REPORT_ACCESS_REFUSAL_LABELS,
  SCHEDULE_INPUT_PROBLEM_LABELS,
  type ReportScheduleInput,
  type ScheduleInputRefusal,
} from '../lib/schedulable/types';
import { reportingActionErrorFrom, type ReportingActionError } from './report-actions/reportingActionErrors';

/** The namespace every message key below lives in. */
const NS = 'msp/reports';

/** Copy per `reports` verb, so a refusal says what is missing in the user's language. */
const VERB_REFUSALS: Record<'read' | 'create' | 'update' | 'delete', { key: string; defaultValue: string }> = {
  read: {
    key: 'scheduledReports.errors.cannotRead',
    defaultValue: 'You do not have permission to view reports.',
  },
  create: {
    key: 'scheduledReports.errors.cannotCreate',
    defaultValue: 'You do not have permission to schedule reports.',
  },
  update: {
    key: 'scheduledReports.errors.cannotUpdate',
    defaultValue: 'You do not have permission to change scheduled reports.',
  },
  delete: {
    key: 'scheduledReports.errors.cannotDelete',
    defaultValue: 'You do not have permission to delete scheduled reports.',
  },
};

/**
 * Guard: the `reports` verb the operation needs, as a localized refusal rather
 * than a thrown English string — these land in a fully translated screen, and
 * only an MSP Admin holds create/update/delete today, so a technician who opens
 * the dialog anyway must not be answered in raw English.
 */
async function reportVerbRefusal(
  user: IUserWithRoles,
  knex: Knex,
  action: 'read' | 'create' | 'update' | 'delete',
): Promise<ReportingActionError | null> {
  if (await hasPermission(user, 'reports', action, knex)) return null;
  const copy = VERB_REFUSALS[action];
  return permissionError(copy.defaultValue, `${NS}:${copy.key}`);
}

/** An access refusal as a localized permission error, keyed off its reason code. */
function accessRefusalError(refusal: ReportAccessRefusal): ReportingActionError {
  const copy = REPORT_ACCESS_REFUSAL_LABELS[refusal.reason];
  return permissionError(refusal.detail, `${NS}:${copy.key}`);
}

/** A rejected payload as a localized action error, keyed off its problem code. */
function scheduleInputError(refusal: ScheduleInputRefusal): ReportingActionError {
  const copy = SCHEDULE_INPUT_PROBLEM_LABELS[refusal.problem];
  return actionError(refusal.reason, `${NS}:${copy.key}`, refusal.params);
}

/**
 * Everything a write needs validated: the payload, the report, the caller's own
 * access to it, and every requested recipient. A refused recipient is fatal
 * here — the person saving the schedule gets to fix it now rather than discover
 * a silent skip in a run log later.
 */
async function validateWrite(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  input: unknown,
  ownerUserId = user.user_id,
): Promise<
  | { ok: false; error: ReportingActionError }
  | { ok: true; value: ReportScheduleInput; timeZone: string }
> {
  const parsed = parseScheduleInput(input);
  if (parsed.ok === false) return { ok: false, error: scheduleInputError(parsed) };

  const { value, report } = parsed;
  const clientId = value.parameters.clientId ?? null;
  const entitlement = await resolveTenantEntitlement(knex, tenant);
  // One cache for the whole write: the caller and every recipient are asked the
  // same tenant-level questions.
  const caches = createReportAccessCaches();

  const access = await checkScheduledReportAccess(knex, {
    tenant,
    user,
    report,
    clientId,
    entitlement,
    caches,
  });
  if (access.ok === false) return { ok: false, error: accessRefusalError(access) };

  // An administrator edits the schedule without becoming its execution identity.
  const owner = ownerUserId === user.user_id ? user : await getUserWithRoles(ownerUserId, tenant);
  if (!owner) return { ok: false, error: permissionError('The owner no longer exists.', `${NS}:scheduledReports.errors.notAvailable`) };
  const ownerAccess = await checkScheduledReportAccess(knex, {
    tenant, user: owner, report, clientId, entitlement, caches,
  });
  if (ownerAccess.ok === false) return { ok: false, error: accessRefusalError(ownerAccess) };

  const recipients = await qualifyRecipients(knex, {
    tenant,
    report,
    clientId,
    entitlement,
    caches,
    dataOwnerId: ownerUserId,
    userIds: value.recipients.userIds,
    contactIds: value.recipients.contactIds,
    contactEmails: value.recipients.contactEmails,
  });
  if (recipients.refused.length > 0) {
    const first = recipients.refused[0];
    const copy = RECIPIENT_REFUSAL_LABELS[first.code];
    return {
      ok: false,
      error: actionError(
        `This recipient cannot receive ${report.reportId}: ${first.reason}`,
        `${NS}:scheduledReports.errors.recipientRefused`,
        // The reason is itself a catalogue entry, resolved by the action
        // boundary, so the sentence is translated end to end.
        { reason: { messageKey: `${NS}:${copy.key}`, defaultValue: copy.defaultValue } },
      ),
    };
  }

  // Save only the selected addresses verified against current tenant contacts.
  if (recipients.contacts.length) {
    value.recipients.contactEmails = Object.fromEntries(recipients.contacts.map(c => [c.contactId, c.email!]));
  } else {
    delete value.recipients.contactEmails;
  }

  // The schedule's clock is the tenant's, not the editor's: a colleague in
  // another zone must not see "07:00" mean a different instant.
  const timeZone = await resolveEffectiveTimeZone(knex, tenant);
  return { ok: true, value, timeZone };
}

/** Rows the caller may see, with the manage flag resolved per row. */
async function visibleSchedules(knex: Knex, tenant: string, user: IUserWithRoles) {
  const rows = await listScheduleRows(knex, tenant);
  if (rows.length === 0) return [];
  const entitlement = await resolveTenantEntitlement(knex, tenant);
  // One cache for the whole page: the same viewer is asked about every row.
  const caches = createReportAccessCaches();
  // Management also needs the update verb; without it the list would offer
  // buttons whose action refuses.
  const canChange = await hasPermission(user, 'reports', 'update', knex);
  const canDelete = await hasPermission(user, 'reports', 'delete', knex);

  const visible: Array<{ row: ReportScheduleRow & { owner_name: string | null }; canManage: boolean; canDelete: boolean }> = [];
  for (const row of rows) {
    const report = findSchedulableReport(row.report_id);
    if (!report) continue;
    const parameters = typeof row.parameters === 'string' ? JSON.parse(row.parameters) : row.parameters;
    const access = await checkScheduledReportAccess(knex, {
      tenant,
      user,
      report,
      clientId: parameters?.clientId ?? null,
      dataOwnerId: row.owner_user_id,
      entitlement,
      caches,
    });
    if (!access.ok) continue;
    const ownsOrAdmin = await canManageSchedule(knex, tenant, row, user);
    visible.push({
      row,
      canManage: canChange && ownsOrAdmin,
      canDelete: canDelete && ownsOrAdmin,
    });
  }
  // Run data is manage-only, exactly like `listReportScheduleRuns`: a skipped
  // recipient carries their email address, so a viewer who may only see the
  // schedule is told nothing about who it reached.
  const warnings = await latestRunWarnings(
    knex,
    tenant,
    visible.filter(({ canManage }) => canManage).map(({ row }) => row.schedule_id),
  );
  return visible.map(({ row, canManage, canDelete }) =>
    mapScheduleRow(row, {
      canManage,
      canDelete,
      lastRunWarnings: canManage ? warnings.get(row.schedule_id) ?? [] : [],
    }),
  );
}

/**
 * What the caller may do with schedules at all, so the hub does not offer a
 * "Schedule" button that leads to a refusal.
 *
 * The stock grants give `reports:create` to the MSP Admin role only — Finance,
 * Manager, Technician, Project Manager and Dispatcher get read — so most people
 * who can see the reports page cannot schedule one. The selected report also
 * has to pass the same server access check as schedule creation.
 */
export const getReportScheduleCapabilities = withAuth(async (user, { tenant }, reportId?: string) => {
  try {
    const { knex } = await createTenantKnex();
    const [canRead, canCreate] = await Promise.all([
      hasPermission(user, 'reports', 'read', knex),
      hasPermission(user, 'reports', 'create', knex),
    ]);
    const report = reportId ? findSchedulableReport(reportId) : undefined;
    const access = report ? await checkScheduledReportAccess(knex, {
      tenant, user, report, selectingClient: true, entitlement: await resolveTenantEntitlement(knex, tenant),
    }) : null;
    return { canRead, canCreate: canRead && canCreate && (!reportId || Boolean(access?.ok)) };
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const listReportSchedules = withAuth(async (user, { tenant }) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'read');
    if (refused) return refused;
    return await visibleSchedules(knex, tenant, user);
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const getReportSchedule = withAuth(async (user, { tenant }, scheduleId: string) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'read');
    if (refused) return refused;
    const schedules = await visibleSchedules(knex, tenant, user);
    const found = schedules.find((schedule) => schedule.scheduleId === scheduleId);
    if (!found) {
      return permissionError(
        'That schedule is not available to you.',
        `${NS}:scheduledReports.errors.notAvailable`,
      );
    }
    return found;
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const createReportSchedule = withAuth(async (user, { tenant }, input: unknown) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'create')
      ?? await reportVerbRefusal(user, knex, 'read');
    if (refused) return refused;
    const validated = await validateWrite(knex, tenant, user, input);
    if (validated.ok === false) return validated.error;

    const { value, timeZone } = validated;
    const scheduleId = await insertScheduleRow(knex, tenant, {
      ...value,
      ownerUserId: user.user_id,
      createdBy: user.user_id,
      nextRunAt: computeNextRunAt(value.recurrence, value.sendTime, timeZone),
      timeZone,
    });
    return { success: true as const, scheduleId };
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

function storedRecurrence(row: ReportScheduleRow): ReportScheduleRow['recurrence'] {
  return typeof row.recurrence === 'string' ? JSON.parse(row.recurrence) : row.recurrence;
}

/** The management gate for everything that touches an existing row. */
async function loadManageable(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  scheduleId: string,
): Promise<{ ok: true; row: ReportScheduleRow } | { ok: false; error: ReportingActionError }> {
  const row = await findScheduleRow(knex, tenant, scheduleId);
  if (!row) {
    return {
      ok: false,
      error: actionError('That schedule no longer exists.', `${NS}:scheduledReports.errors.notFound`),
    };
  }

  const report = findSchedulableReport(row.report_id);
  if (!report) {
    return {
      ok: false,
      error: actionError(
        `Unknown report "${row.report_id}".`,
        `${NS}:${SCHEDULE_INPUT_PROBLEM_LABELS.unknown_report.key}`,
      ),
    };
  }

  const parameters = typeof row.parameters === 'string' ? JSON.parse(row.parameters) : row.parameters;
  const entitlement = await resolveTenantEntitlement(knex, tenant);
  const access = await checkScheduledReportAccess(knex, {
    tenant,
    user,
    report,
    clientId: parameters?.clientId ?? null,
    dataOwnerId: row.owner_user_id,
    entitlement,
  });
  if (!access.ok) {
    return {
      ok: false,
      error: permissionError(
        'That schedule is not available to you.',
        `${NS}:scheduledReports.errors.notAvailable`,
      ),
    };
  }

  if (!(await canManageSchedule(knex, tenant, row, user))) {
    return {
      ok: false,
      error: permissionError(
        'Only the schedule owner or an administrator can change it.',
        `${NS}:scheduledReports.errors.notOwner`,
      ),
    };
  }
  return { ok: true, row };
}

export const updateReportSchedule = withAuth(
  async (user, { tenant }, scheduleId: string, input: unknown) => {
    try {
      const { knex } = await createTenantKnex();
      const refused = await reportVerbRefusal(user, knex, 'update');
      if (refused) return refused;
      const existing = await loadManageable(knex, tenant, user, scheduleId);
      if (existing.ok === false) return existing.error;

      const payload = input && typeof input === 'object' ? { ...(input as object) } : input;
      // The report a schedule names is fixed at creation: an edit that repointed
      // it would re-run every access decision against a different report.
      if (payload && typeof payload === 'object') {
        (payload as { reportId?: string }).reportId = existing.row.report_id;
      }

      const validated = await validateWrite(knex, tenant, user, payload, existing.row.owner_user_id);
      if (validated.ok === false) return validated.error;

      const { value, timeZone } = validated;
      await knex.transaction(async (trx) => {
        // Locked, so the dispatcher cannot claim an occurrence between reading
        // the last hand-off and writing the next run.
        const current = await findScheduleRow(trx, tenant, scheduleId, { forUpdate: true });
        if (!current) return;
        const cadenceKept = current.next_run_at !== null && isSameCadence(value, {
          recurrence: storedRecurrence(current), sendTime: current.send_time,
        });
        await updateScheduleRow(trx, tenant, scheduleId, {
          ...value,
          ...(cadenceKept ? {} : {
            nextRun: {
              at: computeNextRunAfterDispatch(value.recurrence, value.sendTime, timeZone, current.last_dispatched_at),
              timeZone,
            },
          }),
          updatedBy: user.user_id,
        });
      });
      return { success: true as const };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const setReportSchedulePaused = withAuth(
  async (user, { tenant }, scheduleId: string, paused: boolean) => {
    try {
      const { knex } = await createTenantKnex();
      const refused = await reportVerbRefusal(user, knex, 'update');
      if (refused) return refused;
      const existing = await loadManageable(knex, tenant, user, scheduleId);
      if (existing.ok === false) return existing.error;

      // Stopping mail needs no valid recipients; a broken schedule is exactly
      // the one somebody wants to pause.
      if (paused) {
        await setSchedulePaused(knex, tenant, scheduleId, {
          isPaused: true,
          reason: 'manual',
          updatedBy: user.user_id,
        });
        return { success: true as const };
      }

      // Resuming validates the stored inputs against current access.
      const row = existing.row;
      const parameters = typeof row.parameters === 'string' ? JSON.parse(row.parameters) : row.parameters;
      const validated = await validateWrite(knex, tenant, user, {
        reportId: row.report_id,
        name: row.name,
        parameters,
        recurrence: storedRecurrence(row),
        sendTime: row.send_time,
        formats: typeof row.formats === 'string' ? JSON.parse(row.formats) : row.formats,
        includeLink: row.include_link,
        recipients: typeof row.recipients === 'string' ? JSON.parse(row.recipients) : row.recipients,
      }, row.owner_user_id);
      if (validated.ok === false) return validated.error;

      const { timeZone } = validated;
      await knex.transaction(async (trx) => {
        const current = await findScheduleRow(trx, tenant, scheduleId, { forUpdate: true });
        if (!current) return;
        await setSchedulePaused(trx, tenant, scheduleId, {
          isPaused: false,
          reason: null,
          nextRunAt: computeNextRunAfterDispatch(
            storedRecurrence(current), current.send_time, timeZone, current.last_dispatched_at,
          ),
          timeZone,
          updatedBy: user.user_id,
        });
      });
      return { success: true as const };
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

export const deleteReportSchedule = withAuth(async (user, { tenant }, scheduleId: string) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'delete');
    if (refused) return refused;
    const existing = await loadManageable(knex, tenant, user, scheduleId);
    if (existing.ok === false) return existing.error;
    await deleteScheduleRow(knex, tenant, scheduleId);
    return { success: true as const };
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const sendReportScheduleNow = withAuth(async (user, { tenant }, scheduleId: string) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'update');
    if (refused) return refused;
    const existing = await loadManageable(knex, tenant, user, scheduleId);
    if (existing.ok === false) return existing.error;

    // Still rendered as the OWNER, not as whoever pressed the button: a
    // "send now" must deliver the same document the cadence would.
    const startedAt = new Date();
    try {
      await enqueueImmediateJob(REPORT_SCHEDULE_SEND_JOB, {
        tenantId: tenant,
        scheduleId,
        reason: 'manual',
      });
    } catch {
      const key = 'scheduledReports.runError.manualEnqueueFailed';
      const message = 'The report could not be queued. Please try again.';
      await knex.transaction(trx => recoverFailedScheduleEnqueue(
        trx, tenant, existing.row, null, startedAt, reportMessage(key, message),
      ));
      return actionError(message, `${NS}:${key}`);
    }
    return { success: true as const };
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

export const listReportScheduleRuns = withAuth(async (user, { tenant }, scheduleId: string) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'read');
    if (refused) return refused;
    // Run history names recipients, so it follows the manage gate, not the read one.
    const manageRefused = await reportVerbRefusal(user, knex, 'update');
    if (manageRefused) return manageRefused;
    const existing = await loadManageable(knex, tenant, user, scheduleId);
    if (existing.ok === false) return existing.error;
    return await listRunsForSchedule(knex, tenant, scheduleId);
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});

/**
 * Internal users the recipient picker may offer for `reportId` (and `clientId`
 * for a per-client report): exactly those the save would accept.
 */
export const listReportScheduleRecipientOptions = withAuth(
  async (user, { tenant }, reportId: string, clientId?: string | null, scheduleId?: string) => {
    try {
      const { knex } = await createTenantKnex();
      const refused = await reportVerbRefusal(user, knex, 'read');
      if (refused) return refused;
      const report = findSchedulableReport(reportId);
      if (!report) {
        return actionError(
          `Unknown report "${reportId}".`,
          `${NS}:${SCHEDULE_INPUT_PROBLEM_LABELS.unknown_report.key}`,
        );
      }
      if (report.perClient && !clientId) return [];
      const entitlement = await resolveTenantEntitlement(knex, tenant);
      const access = await checkScheduledReportAccess(knex, {
        tenant,
        user,
        report,
        clientId: clientId ?? null,
        entitlement,
      });
      if (access.ok === false) return accessRefusalError(access);
      const existing = scheduleId ? await loadManageable(knex, tenant, user, scheduleId) : null;
      if (existing?.ok === false) return existing.error;
      if (existing?.ok && existing.row.report_id !== reportId) {
        return permissionError('That schedule is not available.', `${NS}:scheduledReports.errors.notAvailable`);
      }
      return await listEligibleUserRecipients(knex, {
        tenant,
        report,
        clientId: clientId ?? null,
        entitlement,
        dataOwnerId: existing?.ok ? existing.row.owner_user_id : user.user_id,
      });
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);

/**
 * Contacts the picker may offer: only for a report that opted in to being
 * client-shareable, is not financial, and only the contacts of the one client
 * the report is about. Everything else gets an empty list, so the dialog cannot
 * put a contact in front of someone for a report that may not reach them.
 */
export const listReportScheduleContactOptions = withAuth(
  async (user, { tenant }, reportId: string, clientId: string) => {
    try {
      const { knex } = await createTenantKnex();
      const refused = await reportVerbRefusal(user, knex, 'read');
      if (refused) return refused;
      const report = findSchedulableReport(reportId);
      if (!report || !permitsContactRecipients(report) || !clientId) return [];
      if (report.perClient && !clientId) return [];
      const entitlement = await resolveTenantEntitlement(knex, tenant);
      const access = await checkScheduledReportAccess(knex, {
        tenant,
        user,
        report,
        clientId,
        entitlement,
      });
      if (access.ok === false) return accessRefusalError(access);
      return await listClientContactOptions(knex, tenant, clientId);
    } catch (error) {
      const expected = reportingActionErrorFrom(error);
      if (expected) return expected;
      throw error;
    }
  },
);


/** Filter choices are report-gated and tenant-scoped; table names come only from descriptors. */
export const listReportScheduleFilterOptions = withAuth(async (user, { tenant }, reportId: string, clientId?: string | null) => {
  try {
    const { knex } = await createTenantKnex();
    const refused = await reportVerbRefusal(user, knex, 'read');
    if (refused) return refused;
    const report = findSchedulableReport(reportId);
    if (!report) return actionError('Unknown report', `${NS}:scheduledReports.errors.unknownReport`);
    const access = await checkScheduledReportAccess(knex, {
      tenant, user, report, clientId, selectingClient: true, entitlement: await resolveTenantEntitlement(knex, tenant),
    });
    if (access.ok === false) return accessRefusalError(access);
    const db = tenantDb(knex, tenant);
    const result: Record<string, Array<{ value: string; label: string }>> = {};
    for (const field of report.filterFields) {
      switch (field.optionSource) {
        case 'users':
          result[field.id] = await db.table('users').where({ user_type: 'internal', is_inactive: false })
            .select('user_id as value', knex.raw("TRIM(CONCAT(first_name, ' ', last_name)) as label")).orderBy('first_name');
          break;
        case 'survey_templates':
          result[field.id] = await db.table('survey_templates').select('template_id as value', 'template_name as label').orderBy('template_name');
          break;
        case 'boards':
          result[field.id] = await db.table('boards').where({ is_inactive: false }).select('board_id as value', 'board_name as label').orderBy('board_name');
          break;
        case 'categories':
          result[field.id] = dedupeStandardCategoriesForFilter(
            await db.table('categories').select('category_id', 'category_name', 'board_id', 'parent_category', 'standard_category_id').orderBy('category_name'),
          ).map(row => ({ value: row.category_id, label: row.category_name }));
          break;
      }
    }
    return result;
  } catch (error) {
    const expected = reportingActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
});
