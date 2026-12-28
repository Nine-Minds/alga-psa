import type { EventType } from '@alga-psa/event-schemas';

export type ProjectWebhookPublicEvent =
  | 'project.created'
  | 'project.updated'
  | 'project.status_changed'
  | 'project.assigned'
  | 'project.closed'
  | 'project.completed'
  | 'project.task.created'
  | 'project.task.updated'
  | 'project.task.status_changed'
  | 'project.task.assigned'
  | 'project.task.completed'
  | 'project.task.unassigned'
  | 'project.task.deleted'
  | 'project.task.checklist.updated'
  | 'project.task.comment.added'
  | 'project.task.comment.updated'
  | 'project.task.comment.deleted';

export type ProjectWebhookInternalEvent =
  | 'PROJECT_CREATED'
  | 'PROJECT_UPDATED'
  | 'PROJECT_STATUS_CHANGED'
  | 'PROJECT_ASSIGNED'
  | 'PROJECT_CLOSED'
  | 'PROJECT_TASK_CREATED'
  | 'PROJECT_TASK_UPDATED'
  | 'PROJECT_TASK_STATUS_CHANGED'
  | 'PROJECT_TASK_ASSIGNED'
  | 'PROJECT_TASK_COMPLETED'
  | 'PROJECT_TASK_UNASSIGNED'
  | 'PROJECT_TASK_DELETED'
  | 'PROJECT_TASK_CHECKLIST_UPDATED'
  | 'PROJECT_TASK_COMMENT_CREATED'
  | 'PROJECT_TASK_COMMENT_UPDATED'
  | 'PROJECT_TASK_COMMENT_DELETED';

export const PROJECT_INTERNAL_TO_PUBLIC = {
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
} as const satisfies Partial<Record<EventType, readonly ProjectWebhookPublicEvent[]>>;

const PROJECT_TASK_INTERNAL_EVENTS = new Set<ProjectWebhookInternalEvent>([
  'PROJECT_TASK_CREATED',
  'PROJECT_TASK_UPDATED',
  'PROJECT_TASK_STATUS_CHANGED',
  'PROJECT_TASK_ASSIGNED',
  'PROJECT_TASK_COMPLETED',
  'PROJECT_TASK_UNASSIGNED',
  'PROJECT_TASK_DELETED',
  'PROJECT_TASK_CHECKLIST_UPDATED',
  'PROJECT_TASK_COMMENT_CREATED',
  'PROJECT_TASK_COMMENT_UPDATED',
  'PROJECT_TASK_COMMENT_DELETED',
]);

export function publicEventsForProject(eventType: EventType | string): ProjectWebhookPublicEvent[] {
  const mapped = PROJECT_INTERNAL_TO_PUBLIC[eventType as ProjectWebhookInternalEvent];
  return mapped ? [...mapped] : [];
}

export function isProjectTaskEvent(eventType: EventType | string): boolean {
  return PROJECT_TASK_INTERNAL_EVENTS.has(eventType as ProjectWebhookInternalEvent);
}
