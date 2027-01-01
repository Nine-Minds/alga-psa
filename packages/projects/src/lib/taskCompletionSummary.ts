/** The per-row signals a masked task carries about its status. */
export interface CompletionTaskRow {
  phase_id?: string | null;
  status_hidden?: boolean;
  hidden_fields?: readonly string[];
}

/** True when the reader's restrictions hide this task's status, so its open/closed state is unknown. */
export function taskStatusHidden(task: CompletionTaskRow): boolean {
  return task.status_hidden === true
    || Boolean(task.hidden_fields?.some((field) => field === 'is_closed' || field === 'project_status_mapping_id' || field === 'status_name'));
}

export interface TaskCompletionSummary {
  total: number;
  closed: number;
  /** A task in the set has a hidden status: the ratio cannot be shown, and must not read as 0% complete. */
  hidden: boolean;
}

/** Completion over exactly the tasks given (the ones the reader can see). Unknown statuses are never counted closed. */
export function summarizeTaskCompletion<T extends CompletionTaskRow>(
  tasks: readonly T[],
  isClosed: (task: T) => boolean,
): TaskCompletionSummary {
  let closed = 0;
  let hidden = false;
  for (const task of tasks) {
    if (taskStatusHidden(task)) hidden = true;
    else if (isClosed(task)) closed += 1;
  }
  return { total: tasks.length, closed, hidden };
}

/** The percentage of a summary, or null when it is hidden. An empty visible set is 0%. */
export function taskCompletionPercent(summary: TaskCompletionSummary): number | null {
  if (summary.hidden) return null;
  return summary.total > 0 ? (summary.closed / summary.total) * 100 : 0;
}
