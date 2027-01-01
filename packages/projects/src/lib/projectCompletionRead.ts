import type { Knex } from 'knex';
import { coManagedProjectFamilyMask } from '@alga-psa/co-managed/projectFieldMask';
import { loadAuthorizedProjectTasks, projectTaskHiddenFields } from './projectTaskReadProjection';
import { summarizeTaskCompletion, taskCompletionPercent } from './taskCompletionSummary';

/**
 * Completion as one reader may see it. Counts are taken over the masked task projection only, so a task the
 * reader cannot see is not counted and a status the reader cannot see never reads as "not closed".
 * `hidden` means the ratio cannot be shown truthfully: the task rows or their statuses are restricted.
 */
export interface VisibleProjectCompletion {
  total: number;
  closed: number;
  hidden: boolean;
  /** The tasks the reader can see, for callers that stay inside that set (time totals, recent work). */
  visibleTaskIds: string[];
  /** Per-phase counts over the same visible set. */
  perPhase: Record<string, { total: number; closed: number; hidden: boolean }>;
}

export async function loadVisibleProjectCompletion(
  trx: Knex.Transaction,
  tenant: string,
  projectId: string,
  redactedFields: string[],
): Promise<VisibleProjectCompletion> {
  const tasks = await loadAuthorizedProjectTasks(trx, tenant, projectId, redactedFields);
  const statusHiddenByPolicy = ['is_closed', 'project_status_mapping_id'].some((field) => projectTaskHiddenFields(redactedFields).has(field));
  const rows = tasks.map((task) => ({
    ...task,
    // Policy hides the status for every row, including rows whose stored mapping is absent.
    status_hidden: task.status_hidden === true || statusHiddenByPolicy,
  }));
  const isClosed = (task: (typeof rows)[number]) => task.is_closed === true;
  const all = summarizeTaskCompletion(rows, isClosed);
  const byPhase = new Map<string, typeof rows>();
  for (const task of rows) byPhase.set(task.phase_id, [...(byPhase.get(task.phase_id) ?? []), task]);
  const tasksHidden = coManagedProjectFamilyMask(redactedFields, 'project_task').dropRow;
  return {
    ...all,
    hidden: all.hidden || tasksHidden || statusHiddenByPolicy,
    visibleTaskIds: rows.map((task) => task.task_id),
    perPhase: Object.fromEntries([...byPhase].map(([phaseId, phaseTasks]) => [phaseId, summarizeTaskCompletion(phaseTasks, isClosed)])),
  };
}

/** The percentage of a visible ratio, or null when the reader's restrictions keep it from being shown. */
export function visibleCompletionPercent(completion: Pick<VisibleProjectCompletion, 'total' | 'closed' | 'hidden'>): number | null {
  return taskCompletionPercent(completion);
}
