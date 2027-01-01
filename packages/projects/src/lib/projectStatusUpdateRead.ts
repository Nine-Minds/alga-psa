import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { IClientPortalConfig } from '@alga-psa/types';
import { loadAuthorizedProjectPhases } from './projectPhaseReadProjection';
import { loadAuthorizedProjectTasks } from './projectTaskReadProjection';
import { loadVisibleProjectCompletion, visibleCompletionPercent } from './projectCompletionRead';
import { taskStatusHidden } from './taskCompletionSummary';

/** How far back "recently completed" reaches, and how many entries it carries. */
const RECENT_WINDOW_DAYS = 30;
const RECENT_ITEM_LIMIT = 8;

export interface StatusUpdateProjectScope {
  project_id: string;
  budgeted_hours: string | number | null;
}

/** Task and hour metrics over the tasks and statuses this reader can see, mirroring calculateProjectCompletion. */
export async function fetchProjectMetrics(knex: Knex, tenant: string, project: StatusUpdateProjectScope, redactedFields: string[]) {
  const scopedDb = tenantDb(knex, tenant);
  const completion = await withTransaction(knex, (trx) =>
    loadVisibleProjectCompletion(trx, tenant, project.project_id, redactedFields));

  const timeQuery = scopedDb.table('time_entries as te');
  scopedDb.tenantJoin(timeQuery, 'project_tasks as t', 'te.work_item_id', 't.task_id', {
    on(join) {
      join.andOn('te.work_item_type', '=', knex.raw("'project_task'"));
    },
  });
  scopedDb.tenantJoin(timeQuery, 'project_phases as ph', 't.phase_id', 'ph.phase_id');
  const timeRow = await timeQuery
    .where('ph.project_id', project.project_id)
    .whereIn('t.task_id', completion.visibleTaskIds)
    .select(knex.raw('COALESCE(SUM(te.billable_duration), 0) as spent_minutes'))
    .first();

  const tasksTotal = completion.total;
  const tasksClosed = completion.closed;
  const percent = visibleCompletionPercent(completion);
  const budgetedHours = (Number(project.budgeted_hours ?? 0) || 0) / 60;
  const spentHours = (Number((timeRow as any)?.spent_minutes ?? 0) || 0) / 60;

  return {
    tasksTotal,
    tasksClosed,
    taskCompletionPercent: percent === null ? null : Math.round(percent),
    budgetedHours,
    spentHours,
    budgetPercent: budgetedHours > 0 ? Math.min(100, Math.round((spentHours / budgetedHours) * 100)) : null,
  };
}

/**
 * Recently finished work the client is already allowed to see. Phases and tasks
 * are each gated on the portal config, so a project that hides its task list
 * never ships task names out by email.
 */
export async function fetchRecentlyCompleted(
  knex: Knex,
  tenant: string,
  project: StatusUpdateProjectScope,
  config: IClientPortalConfig,
  locale: string,
  redactedFields: string[],
): Promise<string[]> {
  const since = Date.now() - RECENT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const entries: Array<{ name: string; completedAt: Date | string }> = [];
  const inWindow = (value: unknown): value is Date | string =>
    value != null && new Date(value as string).getTime() >= since;

  // Both lists come from the masked projections the task and phase readers use: a hidden title stays
  // neutral, and a row whose date or status is hidden cannot be shown as recently completed.
  await withTransaction(knex, async (trx) => {
    if (config.show_phases) {
      const phases = await loadAuthorizedProjectPhases(trx, tenant, project.project_id, redactedFields);
      for (const phase of phases) {
        if (inWindow(phase.completed_at)) entries.push({ name: phase.phase_name, completedAt: phase.completed_at });
      }
    }
    if (config.show_tasks) {
      const tasks = await loadAuthorizedProjectTasks(trx, tenant, project.project_id, redactedFields);
      for (const task of tasks) {
        if (taskStatusHidden(task) || task.is_closed !== true) continue;
        if (inWindow(task.updated_at)) entries.push({ name: task.task_name, completedAt: task.updated_at as Date | string });
      }
    }
  });

  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  return entries
    .sort((left, right) => new Date(right.completedAt).getTime() - new Date(left.completedAt).getTime())
    .slice(0, RECENT_ITEM_LIMIT)
    .map((entry) => {
      const date = new Date(entry.completedAt);
      return Number.isNaN(date.getTime()) ? entry.name : `${entry.name} — ${formatter.format(date)}`;
    });
}

