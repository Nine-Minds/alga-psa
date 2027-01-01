'use server'

import type { ITimeEntry, IUserWithRoles } from '@alga-psa/types';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { Knex } from 'knex';
import { hasPermission } from '@alga-psa/auth/rbac';
import { isProjectReadFieldHidden, loadAuthorizedProjectProjections } from './projectReadProjection';
import { loadVisibleProjectCompletion, visibleCompletionPercent } from './projectCompletionRead';

export interface ProjectCompletionMetrics {
  taskCompletionPercentage: number;
  totalTasks: number;
  completedTasks: number;
  /**
   * True when the reader's restrictions keep the task ratio from being shown (the task rows or their statuses are
   * hidden). The counts above then cover only what the reader can see and the percentage must not be rendered as 0%.
   */
  taskCompletionHidden?: boolean;
  /**
   * The hours figures derive from the project's budget (`budgeted_hours`). They are ABSENT, not zero, for a reader the
   * kernel closes that column to (a seat technician): a budget of 0 would read as "no budget", and the key itself is
   * commercial. Screens render the hours section only when `budgetedHours` is present.
   */
  hoursCompletionPercentage?: number;
  budgetedHours?: number;
  spentHours?: number;
  remainingHours?: number;
}

/**
 * Calculate project completion metrics based on tasks and hours
 * @param projectId The project ID to calculate metrics for
 * @returns ProjectCompletionMetrics object with task and hours-based completion percentages
 */
export const calculateProjectCompletion = withAuth(async (
  user,
  { tenant },
  projectId: string
): Promise<ProjectCompletionMetrics> => {
  const { knex: db } = await createTenantKnex();
  return await withTransaction(db, async (trx: Knex.Transaction) => {
    const scopedDb = tenantDb(trx, tenant);

    if (!await hasPermission(user, 'project', 'read', trx)) {
      throw new Error('Permission denied: Cannot read project');
    }
    const [authorized] = await loadAuthorizedProjectProjections(trx, tenant, user as IUserWithRoles, [projectId]);
    if (!authorized) throw new Error('Permission denied: Cannot read project');
    const { project, redactedFields } = authorized;
    const budgetClosed = isProjectReadFieldHidden(redactedFields, 'budgeted_hours');

    // Only tasks and statuses this reader can see take part in the totals.
    const completion = await loadVisibleProjectCompletion(trx, tenant, projectId, redactedFields);
    const totalTasks = completion.total;
    const completedTasks = completion.closed;
    const taskCompletionHidden = completion.hidden;
    const taskCompletionPercentage = visibleCompletionPercent(completion) ?? 0;

    if (budgetClosed) return { taskCompletionPercentage, totalTasks, completedTasks, ...(taskCompletionHidden ? { taskCompletionHidden } : {}) };

    // Get time entries for the project
    const timeEntriesQuery = scopedDb.table<ITimeEntry>('time_entries');
    scopedDb.tenantJoin(timeEntriesQuery, 'project_tasks', 'time_entries.work_item_id', 'project_tasks.task_id', {
      on: (join) => {
        join.andOn('time_entries.work_item_type', '=', trx.raw("'project_task'"));
      },
    });
    scopedDb.tenantJoin(timeEntriesQuery, 'project_phases', 'project_tasks.phase_id', 'project_phases.phase_id');
    const timeEntries = await timeEntriesQuery
      .where('project_phases.project_id', projectId)
      .whereIn('project_tasks.task_id', completion.visibleTaskIds)
      .select('time_entries.billable_duration');

    // Calculate hours-based completion
    const budgetedHours = Number(project.budgeted_hours || 0) / 60; // Convert minutes to hours
    // Convert billable_duration from minutes to hours
    const spentMinutes = timeEntries.reduce((total, entry) => total + entry.billable_duration, 0);
    const spentHours = spentMinutes / 60; // Convert minutes to hours for display
    const remainingHours = Math.max(0, budgetedHours - spentHours);
    const hoursCompletionPercentage = budgetedHours > 0 ? Math.min(100, (spentHours / budgetedHours) * 100) : 0;

    return {
      taskCompletionPercentage,
      hoursCompletionPercentage,
      totalTasks,
      completedTasks,
      ...(taskCompletionHidden ? { taskCompletionHidden } : {}),
      budgetedHours,
      spentHours,
      remainingHours
    };
  });
});
