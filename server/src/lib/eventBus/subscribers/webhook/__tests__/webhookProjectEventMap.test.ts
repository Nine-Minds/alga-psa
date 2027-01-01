import { describe, expect, it } from 'vitest';

import {
  PROJECT_INTERNAL_TO_PUBLIC,
  isProjectTaskEvent,
  publicEventsForProject,
} from '../webhookProjectEventMap';

describe('webhookProjectEventMap', () => {
  it('maps every project internal event to the expected public event', () => {
    expect(PROJECT_INTERNAL_TO_PUBLIC).toEqual({
      PROJECT_CREATED: ['project.created'],
      PROJECT_UPDATED: ['project.updated'],
      PROJECT_STATUS_CHANGED: ['project.status_changed'],
      PROJECT_ASSIGNED: ['project.assigned'],
      PROJECT_CLOSED: ['project.closed', 'project.completed'],
      PROJECT_TASK_CREATED: ['project.task.created'],
      PROJECT_TASK_UPDATED: ['project.task.updated'],
      PROJECT_TASK_STATUS_CHANGED: ['project.task.status_changed'],
      PROJECT_TASK_ASSIGNED: ['project.task.assigned'],
      PROJECT_TASK_COMPLETED: ['project.task.completed'],
      PROJECT_TASK_UNASSIGNED: ['project.task.unassigned'],
      PROJECT_TASK_DELETED: ['project.task.deleted'],
      PROJECT_TASK_CHECKLIST_UPDATED: ['project.task.checklist.updated'],
      PROJECT_TASK_COMMENT_CREATED: ['project.task.comment.added'],
      PROJECT_TASK_COMMENT_UPDATED: ['project.task.comment.updated'],
      PROJECT_TASK_COMMENT_DELETED: ['project.task.comment.deleted'],
    });

    expect(publicEventsForProject('PROJECT_CLOSED')).toEqual(['project.closed', 'project.completed']);
    expect(publicEventsForProject('UNKNOWN')).toEqual([]);
    // The same comment is also on the bus as TASK_COMMENT_ADDED; mapping it would deliver twice.
    expect(publicEventsForProject('TASK_COMMENT_ADDED')).toEqual([]);
  });

  it('identifies only project task internal events as task events', () => {
    expect(isProjectTaskEvent('PROJECT_TASK_CREATED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_UPDATED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_STATUS_CHANGED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_ASSIGNED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_COMPLETED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_UNASSIGNED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_DELETED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_CHECKLIST_UPDATED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_COMMENT_CREATED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_COMMENT_UPDATED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_TASK_COMMENT_DELETED')).toBe(true);
    expect(isProjectTaskEvent('PROJECT_CREATED')).toBe(false);
    expect(isProjectTaskEvent('PROJECT_CLOSED')).toBe(false);
  });
});
