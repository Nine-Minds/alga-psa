import { TaskDescriptionImageError } from '@alga-psa/shared/lib/taskDescriptionUploadSession';
import { ROW_NOT_PERMITTED, isPermissionDenied } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';

export const taskMessage = (key: string, text: string, params?: RecordsImportMessage['params']): RecordsImportMessage => ({
  text,
  key: `features/projects:import.rows.${key}`,
  ...(params ? { params } : {}),
});

export const failRow = (key: string, text: string, params?: RecordsImportMessage['params']): never => {
  throw new RecordsImportRowError(taskMessage(key, text, params));
};

/** What the results list says about an error a task row failed with. Null for one that is not about the row. */
export function describeProjectTaskRowError(error: unknown): RecordsImportMessage | null {
  if (error instanceof RecordsImportRowError) return error.detail;
  // Before the general refusal: its own text says "Permission denied" too.
  if (error instanceof TaskDescriptionImageError) {
    return error.kind === 'forbidden'
      ? taskMessage('imageNotPermitted', 'You cannot use an image in this description. The row was not imported.')
      : taskMessage('imageUnavailable', 'An image in this description is no longer available. The row was not imported.');
  }
  if (isPermissionDenied(error)) return ROW_NOT_PERMITTED;

  const { code, column } = (error ?? {}) as { code?: string; column?: string };
  if (code === 'HUMAN_WORK_ASSIGNEE_INVALID') {
    return taskMessage('assigneeInvalid', 'The assignee cannot be given this task. Choose an active internal user.');
  }
  if (code === '23505') return taskMessage('conflict', 'The row conflicts with an existing task, phase, or status. Import it again.');
  if (code === '23503') return taskMessage('referenceMissing', 'A phase, status, priority, service, or user this row uses no longer exists. Import the file again.');
  if (code === '23502' && column) return taskMessage('missingValueNamed', `Missing required value: ${column}.`, { field: column });
  // The database's own text would quote the SQL.
  if (code?.startsWith('22') || code?.startsWith('23')) return taskMessage('invalidValue', 'One of the values in this row is invalid.');
  return null;
}
