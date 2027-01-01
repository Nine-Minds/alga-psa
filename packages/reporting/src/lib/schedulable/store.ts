/**
 * Reads and writes of `report_schedules` / `report_schedule_runs`.
 *
 * Every statement goes through `tenantDb`, so the tenant is in the WHERE of the
 * read and in the row of the write — these are tenant tables with the tenant in
 * the primary key and no RLS behind them.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { MAX_CONSECUTIVE_FAILURES } from './types';
import { rebaseNextRunAt } from './nextRun';
import type {
  PausedReason,
  RecipientResult,
  ReportSchedule,
  ReportScheduleInput,
  ReportScheduleRun,
  ScheduleFormats,
  ScheduleParameters,
  ScheduleRecipients,
  ScheduleRecurrence,
} from './types';

export const REPORT_SCHEDULES_TABLE = 'report_schedules';
export const REPORT_SCHEDULE_RUNS_TABLE = 'report_schedule_runs';

export interface ReportScheduleRow {
  tenant: string;
  schedule_id: string;
  report_id: string;
  name: string;
  parameters: ScheduleParameters;
  recurrence: ScheduleRecurrence;
  send_time: string;
  formats: ScheduleFormats;
  include_link: boolean;
  recipients: ScheduleRecipients;
  owner_user_id: string;
  created_by: string;
  is_paused: boolean;
  paused_reason: PausedReason | null;
  next_run_at: Date | string | null;
  next_run_timezone: string | null;
  /** When the latest cadence occurrence was handed to the send job. */
  last_dispatched_at: Date | string | null;
  /** That hand-off has not reported an outcome yet. */
  dispatch_pending: boolean;
  last_run_at: Date | string | null;
  last_error: string | null;
  consecutive_failures: number;
}

function jsonValue<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * A stored row as the UI reads it. `canManage` and the run warnings come from
 * the caller.
 *
 * Run data is manage-only — a skipped recipient carries their email address —
 * so a viewer who may see the schedule but not manage it gets none, whatever
 * the caller passed. The same rule `listReportScheduleRuns` enforces.
 */
export function mapScheduleRow(
  row: ReportScheduleRow & { owner_name?: string | null },
  extras: { canManage: boolean; canDelete?: boolean; lastRunWarnings?: RecipientResult[] },
): ReportSchedule {
  const recipients = jsonValue<ScheduleRecipients>(row.recipients, { userIds: [], contactIds: [] });
  return {
    scheduleId: row.schedule_id,
    reportId: row.report_id,
    name: row.name,
    parameters: jsonValue<ScheduleParameters>(row.parameters, { filters: {} }),
    recurrence: jsonValue<ScheduleRecurrence>(row.recurrence, { frequency: 'weekly', weekday: 1 }),
    sendTime: row.send_time,
    formats: jsonValue<ScheduleFormats>(row.formats, { pdf: true, csv: false }),
    includeLink: Boolean(row.include_link),
    recipients: extras.canManage ? recipients : { userIds: recipients.userIds, contactIds: recipients.contactIds },
    ownerUserId: row.owner_user_id,
    ownerName: row.owner_name ?? null,
    createdBy: row.created_by,
    isPaused: Boolean(row.is_paused),
    pausedReason: row.paused_reason,
    nextRunAt: iso(row.next_run_at),
    lastRunAt: iso(row.last_run_at),
    lastError: row.last_error,
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    canManage: extras.canManage,
    canDelete: Boolean(extras.canDelete),
    lastRunWarnings: extras.canManage ? extras.lastRunWarnings ?? [] : [],
  };
}

export async function listScheduleRows(
  knex: Knex | Knex.Transaction,
  tenant: string,
): Promise<Array<ReportScheduleRow & { owner_name: string | null }>> {
  const db = tenantDb(knex, tenant);
  const query = db.table(`${REPORT_SCHEDULES_TABLE} as s`);
  db.tenantJoin(query, 'users as u', 's.owner_user_id', 'u.user_id', { type: 'left' });
  return query
    .select(
      's.*',
      knex.raw("NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') as owner_name"),
    )
    .orderBy('s.created_at', 'desc');
}

export async function findScheduleRow(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
  options: { forUpdate?: boolean } = {},
): Promise<ReportScheduleRow | null> {
  const query = tenantDb(knex, tenant)
    .table(REPORT_SCHEDULES_TABLE)
    .where({ schedule_id: scheduleId })
    .first();
  if (options.forUpdate) query.forUpdate();
  return (await query) ?? null;
}

export interface InsertScheduleInput extends ReportScheduleInput {
  ownerUserId: string;
  createdBy: string;
  nextRunAt: Date;
  timeZone: string;
}

export async function insertScheduleRow(
  knex: Knex | Knex.Transaction,
  tenant: string,
  input: InsertScheduleInput,
): Promise<string> {
  const [inserted] = await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULES_TABLE)
    .insert({
      tenant,
      report_id: input.reportId,
      name: input.name,
      parameters: JSON.stringify(input.parameters),
      recurrence: JSON.stringify(input.recurrence),
      send_time: input.sendTime,
      formats: JSON.stringify(input.formats),
      include_link: input.includeLink,
      recipients: JSON.stringify(input.recipients),
      owner_user_id: input.ownerUserId,
      created_by: input.createdBy,
      next_run_at: input.nextRunAt,
      next_run_timezone: input.timeZone,
    })
    .returning('schedule_id');
  return typeof inserted === 'string' ? inserted : inserted.schedule_id;
}

export async function updateScheduleRow(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
  input: ReportScheduleInput & {
    /** Absent when the cadence did not change: the pending occurrence stands. */
    nextRun?: { at: Date; timeZone: string };
    updatedBy: string;
  },
): Promise<void> {
  await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULES_TABLE)
    .where({ schedule_id: scheduleId })
    .update({
      // report_id and owner_user_id are deliberately absent: an edit never
      // repoints a schedule at another report, and never transfers ownership,
      // so nobody can borrow the owner's access by editing.
      name: input.name,
      parameters: JSON.stringify(input.parameters),
      recurrence: JSON.stringify(input.recurrence),
      send_time: input.sendTime,
      formats: JSON.stringify(input.formats),
      include_link: input.includeLink,
      recipients: JSON.stringify(input.recipients),
      ...(input.nextRun
        ? { next_run_at: input.nextRun.at, next_run_timezone: input.nextRun.timeZone }
        : {}),
      // The count belongs to the configuration that failed; a saved edit has
      // re-validated the owner and every recipient, so it starts afresh.
      consecutive_failures: 0,
      updated_by: input.updatedBy,
      updated_at: knex.fn.now(),
    });
}

export async function setSchedulePaused(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
  paused: { isPaused: boolean; reason: PausedReason | null; nextRunAt?: Date | null; timeZone?: string; updatedBy?: string },
): Promise<void> {
  await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULES_TABLE)
    .where({ schedule_id: scheduleId })
    .update({
      is_paused: paused.isPaused,
      paused_reason: paused.reason,
      ...(paused.nextRunAt !== undefined ? { next_run_at: paused.nextRunAt } : {}),
      ...(paused.timeZone ? { next_run_timezone: paused.timeZone } : {}),
      // Without this, the first failure after resuming an auto-paused schedule
      // would pause it again.
      ...(paused.isPaused ? {} : { consecutive_failures: 0 }),
      ...(paused.updatedBy ? { updated_by: paused.updatedBy } : {}),
      updated_at: knex.fn.now(),
    });
}

export async function deleteScheduleRow(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
): Promise<void> {
  const db = tenantDb(knex, tenant);
  await db.table(REPORT_SCHEDULE_RUNS_TABLE).where({ schedule_id: scheduleId }).del();
  await db.table(REPORT_SCHEDULES_TABLE).where({ schedule_id: scheduleId }).del();
}

/**
 * Rebase active schedules after timezone changes, then claim those due in the
 * current zone, advancing `next_run_at` in the same
 * statement. Two dispatcher ticks racing each other therefore claim disjoint
 * sets — the loser's UPDATE matches nothing, so nobody is mailed twice.
 */
export async function claimDueSchedules(
  knex: Knex.Transaction,
  tenant: string,
  now: Date,
  nextRunFor: (row: ReportScheduleRow) => Date,
  timeZone: string,
): Promise<ReportScheduleRow[]> {
  const db = tenantDb(knex, tenant);
  const active: ReportScheduleRow[] = await db
    .table(REPORT_SCHEDULES_TABLE)
    .where('is_paused', false)
    .whereNotNull('next_run_at')
    .select('*');

  const claimed: ReportScheduleRow[] = [];
  for (const row of active) {
    const timezoneChanged = row.next_run_timezone !== timeZone;
    if (!timezoneChanged && new Date(row.next_run_at!).getTime() > now.getTime()) continue;
    // Never claim the instant computed under the old zone. Inspect future
    // rows too: moving east can bring their new send time forward. Preserve
    // the pending local date to avoid repeating an already claimed occurrence.
    const reconciledRunAt = timezoneChanged
      ? rebaseNextRunAt(jsonValue<ScheduleRecurrence>(row.recurrence, { frequency: 'weekly', weekday: 1 }),
        row.send_time, timeZone, now, { nextRunAt: new Date(row.next_run_at!), timeZone: row.next_run_timezone })
      : new Date(row.next_run_at!);
    const isDue = reconciledRunAt.getTime() <= now.getTime();
    const query = db
      .table(REPORT_SCHEDULES_TABLE)
      .where({ schedule_id: row.schedule_id })
      .where('is_paused', false)
      // The optimistic guard: the row must still carry the next_run_at this
      // tick read, or another tick already took it.
      .where('next_run_at', row.next_run_at as Date);
    // The instant can stay the same across a zone change; guard its provenance
    // too so a concurrent rebase cannot turn into a claim of the old clock.
    if (row.next_run_timezone == null) query.whereNull('next_run_timezone');
    else query.where('next_run_timezone', row.next_run_timezone);
    const updated = await query.update({
      next_run_at: isDue ? nextRunFor(row) : reconciledRunAt,
      next_run_timezone: timeZone,
      ...(isDue ? { last_dispatched_at: now, dispatch_pending: true } : {}),
      updated_at: knex.fn.now(),
    });
    if (updated > 0 && isDue) claimed.push(row);
  }
  return claimed;
}

/** Columns a failure writes on the schedule, pausing it at the threshold. */
function failureColumns(knex: Knex | Knex.Transaction, ranAt: Date | string, error: string) {
  return {
    last_run_at: ranAt,
    last_error: error,
    consecutive_failures: knex.raw('consecutive_failures + 1'),
    is_paused: knex.raw('is_paused OR consecutive_failures + 1 >= ?', [MAX_CONSECUTIVE_FAILURES]),
    paused_reason: knex.raw(
      "CASE WHEN NOT is_paused AND consecutive_failures + 1 >= ? THEN 'too_many_failures' ELSE paused_reason END",
      [MAX_CONSECUTIVE_FAILURES],
    ),
  };
}

/** How long a hand-off may stay silent. Well past the send job's five-minute timeout. */
export const DISPATCH_GRACE_MS = 30 * 60_000;

/**
 * Record a failed run for every hand-off that never reported back: the worker
 * died, or the job was lost between the claim and the queue. It is not sent
 * again, because some recipients may already have received it.
 */
export async function recordMissedDispatches(
  knex: Knex | Knex.Transaction,
  tenant: string,
  now: Date,
  error: string,
): Promise<number> {
  const db = tenantDb(knex, tenant);
  const silent: ReportScheduleRow[] = await db
    .table(REPORT_SCHEDULES_TABLE)
    .where('dispatch_pending', true)
    .where('last_dispatched_at', '<=', new Date(now.getTime() - DISPATCH_GRACE_MS))
    .select('*');

  let recorded = 0;
  for (const row of silent) {
    const dispatchedAt = new Date(row.last_dispatched_at!);
    // A later "send now" already explains the schedule's state; keep it, and
    // leave the missed run in the history only.
    const superseded = row.last_run_at !== null && new Date(row.last_run_at) > dispatchedAt;
    const updated = await db
      .table(REPORT_SCHEDULES_TABLE)
      .where({ schedule_id: row.schedule_id })
      .where('dispatch_pending', true)
      .where('last_dispatched_at', dispatchedAt)
      .update({
        dispatch_pending: false,
        ...(superseded ? {} : failureColumns(knex, dispatchedAt, error)),
        updated_at: knex.fn.now(),
      });
    if (!updated) continue;
    await recordRun(knex, tenant, {
      scheduleId: row.schedule_id, startedAt: dispatchedAt, status: 'failed', error,
      recipientResults: [], formats: jsonValue(row.formats, { pdf: true, csv: false }),
    });
    recorded += 1;
  }
  return recorded;
}

/** The send job answered for its hand-off without running (the schedule was paused). */
export async function settleDispatch(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
): Promise<void> {
  await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULES_TABLE)
    .where({ schedule_id: scheduleId })
    .update({ dispatch_pending: false });
}

/** Manual attempts have no claim to restore. Only reschedule a still-current cadence claim. */
export async function recoverFailedScheduleEnqueue(
  knex: Knex | Knex.Transaction,
  tenant: string,
  row: ReportScheduleRow,
  claimedNextRun: Date | null,
  now: Date,
  error: string,
): Promise<void> {
  const schedule = tenantDb(knex, tenant).table(REPORT_SCHEDULES_TABLE)
    .where({ schedule_id: row.schedule_id });
  if (claimedNextRun) schedule.where('is_paused', false).where('next_run_at', claimedNextRun);
  const updated = await schedule.update({
    // The occurrence was never handed off, so its day is not spent either.
    ...(claimedNextRun ? {
      next_run_at: new Date(now.getTime() + 60_000),
      last_dispatched_at: row.last_dispatched_at ?? null,
      dispatch_pending: false,
    } : {}),
    ...failureColumns(knex, now, error),
    updated_at: knex.fn.now(),
  });
  // Deleted, paused or rescheduled while the queue call was in flight.
  if (!updated) return;
  await recordRun(knex, tenant, {
    scheduleId: row.schedule_id, startedAt: now, status: 'failed', error,
    recipientResults: [], formats: jsonValue(row.formats, { pdf: true, csv: false }),
  });
}

export async function recordRun(
  knex: Knex | Knex.Transaction,
  tenant: string,
  run: {
    scheduleId: string;
    startedAt: Date;
    status: 'succeeded' | 'failed';
    error: string | null;
    recipientResults: RecipientResult[];
    formats: ScheduleFormats;
  },
): Promise<void> {
  await tenantDb(knex, tenant).table(REPORT_SCHEDULE_RUNS_TABLE).insert({
    tenant,
    schedule_id: run.scheduleId,
    started_at: run.startedAt,
    finished_at: new Date(),
    status: run.status,
    error: run.error,
    recipient_results: JSON.stringify(run.recipientResults),
    formats: JSON.stringify(run.formats),
  });
  // Pruned here rather than by the caller: a run row is only ever written from
  // this one place, so the history cannot grow unbounded by someone forgetting.
  await pruneScheduleRuns(knex, tenant, run.scheduleId);
}

/** Outcome bookkeeping on the schedule itself, so the list can explain the last run. */
export async function recordRunOutcome(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
  /** `settlesDispatch`: a cadence run answers for its hand-off; "send now" does not. */
  outcome: { ranAt: Date; error: string | null; settlesDispatch: boolean },
): Promise<void> {
  await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULES_TABLE)
    .where({ schedule_id: scheduleId })
    .update({
      last_run_at: outcome.ranAt,
      last_error: outcome.error,
      consecutive_failures: outcome.error
        ? knex.raw('consecutive_failures + 1')
        : 0,
      ...(outcome.settlesDispatch ? { dispatch_pending: false } : {}),
      updated_at: knex.fn.now(),
    });
}

export async function listRunsForSchedule(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
  limit = 20,
): Promise<ReportScheduleRun[]> {
  const rows = await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULE_RUNS_TABLE)
    .where({ schedule_id: scheduleId })
    .orderBy('started_at', 'desc')
    .limit(limit)
    .select('*');
  return rows.map((row: any) => ({
    runId: row.run_id,
    scheduleId: row.schedule_id,
    startedAt: iso(row.started_at)!,
    finishedAt: iso(row.finished_at),
    status: row.status,
    error: row.error,
    recipientResults: jsonValue<RecipientResult[]>(row.recipient_results, []),
    formats: jsonValue<ScheduleFormats>(row.formats, { pdf: true, csv: false }),
  }));
}

/**
 * The recipients the latest run of each schedule could not deliver to.
 *
 * `DISTINCT ON` so the database returns one row per schedule: the list needs the
 * newest run of each, and reading every run row (each carrying its whole
 * recipient_results document) to throw all but one away grows with history
 * rather than with the number of schedules on screen.
 */
export async function latestRunWarnings(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleIds: readonly string[],
): Promise<Map<string, RecipientResult[]>> {
  const warnings = new Map<string, RecipientResult[]>();
  if (scheduleIds.length === 0) return warnings;
  const rows = await tenantDb(knex, tenant)
    .table(REPORT_SCHEDULE_RUNS_TABLE)
    .whereIn('schedule_id', [...scheduleIds])
    .orderBy([
      { column: 'schedule_id' },
      { column: 'started_at', order: 'desc' },
    ])
    .select(knex.raw('DISTINCT ON (schedule_id) schedule_id, recipient_results'));
  for (const row of rows as any[]) {
    if (warnings.has(row.schedule_id)) continue;
    warnings.set(
      row.schedule_id,
      jsonValue<RecipientResult[]>(row.recipient_results, []).filter((result) => result.status !== 'sent'),
    );
  }
  return warnings;
}

/** Runs kept per schedule. The list shows the latest; the rest is history. */
export const RUN_HISTORY_LIMIT = 50;

/**
 * Drop a schedule's oldest runs past {@link RUN_HISTORY_LIMIT}.
 *
 * Run rows are written every cadence tick forever, so without this a weekly
 * schedule accumulates rows (with their recipient snapshots) for the life of the
 * tenant. Two plain statements rather than one with a subquery: a `NOT IN
 * (SELECT …)` over a distributed table is the shape Citus refuses.
 */
export async function pruneScheduleRuns(
  knex: Knex | Knex.Transaction,
  tenant: string,
  scheduleId: string,
  keep: number = RUN_HISTORY_LIMIT,
): Promise<number> {
  const db = tenantDb(knex, tenant);
  const cutoff = await db
    .table(REPORT_SCHEDULE_RUNS_TABLE)
    .where({ schedule_id: scheduleId })
    .orderBy('started_at', 'desc')
    .offset(keep)
    .limit(1)
    .first('started_at');
  if (!cutoff?.started_at) return 0;
  return db
    .table(REPORT_SCHEDULE_RUNS_TABLE)
    .where({ schedule_id: scheduleId })
    .where('started_at', '<=', cutoff.started_at)
    .del();
}
