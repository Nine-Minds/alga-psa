import { describe, expect, it } from 'vitest';
import { isCoManagedTaskAssignmentAvailable } from '../projectTaskReference';

describe('co-managed task assignment availability', () => {
  it.each([
    'co_managed_project_task_references.revision', 'co_managed_project_task_references.reference_id',
    'co_managed_project_task_references', 'project_tasks', 'project_tasks.task_id',
  ])('is unavailable when %s is hidden', field => {
    expect(isCoManagedTaskAssignmentAvailable([field])).toBe(false);
  });

  it.each([[], ['assignee_name'], ['co_managed_project_task_references.has_assignment'], ['project_tasks.due_date']])(
    'stays available under %j', (...fields) => {
      expect(isCoManagedTaskAssignmentAvailable(fields.flat())).toBe(true);
    });
});
