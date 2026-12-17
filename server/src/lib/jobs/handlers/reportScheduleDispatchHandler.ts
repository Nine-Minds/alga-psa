import logger from '@alga-psa/core/logger';
import { enqueueImmediateJob } from '@alga-psa/core/jobEnqueue';
import { resolveEffectiveTimeZone } from '@alga-psa/db';
import type { TenantSelector } from '@alga-psa/jobs/fanout';
import {
  claimDueSchedules,
  recordMissedDispatches,
  recoverFailedScheduleEnqueue,
  computeNextRunAt,
  REPORT_SCHEDULES_TABLE,
  REPORT_SCHEDULE_SEND_JOB,
  type ReportScheduleRow,
  type ScheduleRecurrence,
} from '@alga-psa/reporting/lib/schedulable';
import { runWithTenant } from 'server/src/lib/db';
import { getConnection } from 'server/src/lib/db/db';

export interface ReportScheduleDispatchJobData extends Record<string, unknown> {
  tenantId: string;
}

export interface ReportScheduleDispatchSummary {
  tenantId: string;
  claimed: number;
}

function parseJson<T>(value: unknown, fallback: T): T {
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

/**
 * One tick per tenant: reconcile timezone changes, claim due schedules and
 * enqueue one send job each.
 *
 * The claim advances `next_run_at` in the same UPDATE that selects the row, so
 * two overlapping ticks (a retried fan-out, two workers) claim disjoint sets and
 * nobody is mailed the same report twice. Each rejected enqueue restores its
 * occurrence for the next tick and records the failure without abandoning the
 * rest of the batch. Repeated queue failures pause at the delivery threshold.
 *
 * The tick also records a failed run for any earlier hand-off whose send job
 * never reported back, so a worker that died mid-send is visible in the list.
 */
export async function reportScheduleDispatchHandler(
  data: ReportScheduleDispatchJobData,
): Promise<ReportScheduleDispatchSummary> {
  if (!data.tenantId) throw new Error('Tenant ID is required for scheduled report dispatch');

  return runWithTenant(data.tenantId, async () => {
    const knex = await getConnection(data.tenantId);
    const timeZone = await resolveEffectiveTimeZone(knex, data.tenantId);
    const now = new Date();

    const nextRunFor = (row: ReportScheduleRow): Date =>
      computeNextRunAt(
        parseJson<ScheduleRecurrence>(row.recurrence, { frequency: 'weekly', weekday: 1 }),
        row.send_time,
        timeZone,
        now,
      );

    try {
      const missed = await knex.transaction(trx => recordMissedDispatches(trx, data.tenantId, now,
        JSON.stringify({ messageKey: 'scheduledReports.runError.runMissing', params: {} })));
      if (missed > 0) {
        logger.warn('[reportScheduleDispatch] Sends never reported an outcome', { tenant: data.tenantId, missed });
      }
    } catch (error) {
      logger.error('[reportScheduleDispatch] Could not record missed sends', { tenant: data.tenantId, error });
    }

    // Commit all advances together before handing work to the external queue.
    // A later claim error must leave even the first occurrence due.
    const claimed = await knex.transaction(trx =>
      claimDueSchedules(trx, data.tenantId, now, nextRunFor, timeZone));
    for (const row of claimed) {
      try {
        await enqueueImmediateJob(REPORT_SCHEDULE_SEND_JOB, {
          tenantId: data.tenantId,
          scheduleId: row.schedule_id,
          reason: 'schedule',
        });
      } catch (error) {
        logger.error('[reportScheduleDispatch] Could not enqueue report', {
          tenant: data.tenantId, scheduleId: row.schedule_id, error,
        });
        try {
          // Restore the occurrence before writing history. A history failure
          // must neither roll back the retry nor strand the remaining claims.
          await recoverFailedScheduleEnqueue(knex, data.tenantId, row, nextRunFor(row), now,
            JSON.stringify({ messageKey: 'scheduledReports.runError.enqueueFailed', params: {} }));
        } catch (recoveryError) {
          logger.error('[reportScheduleDispatch] Could not record enqueue failure', {
            tenant: data.tenantId, scheduleId: row.schedule_id, error: recoveryError,
          });
        }
      }
    }

    if (claimed.length > 0) {
      logger.info('[reportScheduleDispatch] Claimed due report schedules', {
        tenantId: data.tenantId,
        claimed: claimed.length,
      });
    }
    return { tenantId: data.tenantId, claimed: claimed.length };
  });
}

/**
 * Include future schedules so timezone changes that move a send earlier are
 * reconciled, and unanswered hand-offs even when their schedule is now paused.
 */
export const tenantsWithActiveReportSchedules: TenantSelector = (db) => db
  .unscoped<{ tenant: string }>(
    REPORT_SCHEDULES_TABLE,
    'maintenance fanout narrows scheduled-report dispatch to tenants with an active schedule',
  )
  .where((either) => either
    .where((active) => active.where('is_paused', false).whereNotNull('next_run_at'))
    .orWhere('dispatch_pending', true))
  .distinct('tenant');
