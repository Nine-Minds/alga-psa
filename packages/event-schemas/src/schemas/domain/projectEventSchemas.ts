import { z } from 'zod';
import { BaseDomainEventPayloadSchema, changesSchema, updatedFieldsSchema, uuidSchema, entityIdSchema, externalLinkEventFields, writeOriginField } from './commonEventPayloadSchemas';

const TaskDomainEventPayloadSchema = BaseDomainEventPayloadSchema.extend(writeOriginField);

const projectIdSchema = entityIdSchema('Project ID', 'project');
const taskIdSchema = uuidSchema('Task ID');
const userIdSchema = entityIdSchema('User ID', 'user');
const taskCommentIdSchema = uuidSchema('Task Comment ID');

const assignedToTypeSchema = z.enum(['user', 'team']).describe('Assignee type');

export const projectCreatedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  createdByUserId: userIdSchema.optional(),
  createdAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_CREATED');

export type ProjectCreatedEventPayload = z.infer<typeof projectCreatedEventPayloadSchema>;

export const projectUpdatedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  updatedAt: z.string().datetime().optional(),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
}).describe('Payload for PROJECT_UPDATED');

export type ProjectUpdatedEventPayload = z.infer<typeof projectUpdatedEventPayloadSchema>;

export const projectStatusChangedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  previousStatus: z.string().min(1),
  newStatus: z.string().min(1),
  changedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_STATUS_CHANGED');

export type ProjectStatusChangedEventPayload = z.infer<typeof projectStatusChangedEventPayloadSchema>;

export const projectTaskCreatedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  createdByUserId: userIdSchema.optional(),
  createdAt: z.string().datetime().optional(),
  title: z.string().min(1),
  dueDate: z.string().optional(),
  status: z.string().min(1),
}).describe('Payload for PROJECT_TASK_CREATED');

export type ProjectTaskCreatedEventPayload = z.infer<typeof projectTaskCreatedEventPayloadSchema>;

export const projectTaskUpdatedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  updatedAt: z.string().datetime().optional(),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
}).describe('Payload for PROJECT_TASK_UPDATED');

export type ProjectTaskUpdatedEventPayload = z.infer<typeof projectTaskUpdatedEventPayloadSchema>;

export const projectTaskAssignedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  assignedToId: z.string().guid(),
  assignedToType: assignedToTypeSchema,
  assignedByUserId: userIdSchema.optional(),
  assignedByName: z.string().optional().describe('Display name of the user who assigned the task'),
  assignedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_ASSIGNED');

export type ProjectTaskAssignedEventPayload = z.infer<typeof projectTaskAssignedEventPayloadSchema>;

export const projectTaskUnassignedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  previousAssignedToId: z.string().guid().describe('User or team the task was assigned to before'),
  previousAssignedToType: assignedToTypeSchema,
  unassignedByUserId: userIdSchema.optional(),
  unassignedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_UNASSIGNED');

export type ProjectTaskUnassignedEventPayload = z.infer<typeof projectTaskUnassignedEventPayloadSchema>;

const checklistItemIdsSchema = (label: string) => z.array(z.string().guid()).describe(label);

export const projectTaskChecklistChangesSchema = z.object({
  added: checklistItemIdsSchema('Checklist items that are new'),
  changed: checklistItemIdsSchema('Existing items whose text, assignee, done state, due date or position changed'),
  completed: checklistItemIdsSchema('The changed items that went from not done to done'),
  removed: checklistItemIdsSchema('Checklist items that were deleted'),
}).describe('Checklist item ids by what happened to them');

export type ProjectTaskChecklistChanges = z.infer<typeof projectTaskChecklistChangesSchema>;

export const projectTaskChecklistUpdatedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  phaseId: uuidSchema('Phase ID').optional(),
  updatedByUserId: userIdSchema.optional(),
  updatedAt: z.string().datetime().optional(),
  checklist: projectTaskChecklistChangesSchema,
}).describe('Payload for PROJECT_TASK_CHECKLIST_UPDATED');

export type ProjectTaskChecklistUpdatedEventPayload = z.infer<typeof projectTaskChecklistUpdatedEventPayloadSchema>;

export const projectTaskStatusChangedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  previousStatus: z.string().min(1),
  newStatus: z.string().min(1),
  changedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_STATUS_CHANGED');

export type ProjectTaskStatusChangedEventPayload = z.infer<typeof projectTaskStatusChangedEventPayloadSchema>;

export const projectTaskCompletedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  completedByUserId: userIdSchema.optional(),
  completedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_COMPLETED');

export type ProjectTaskCompletedEventPayload = z.infer<typeof projectTaskCompletedEventPayloadSchema>;

export const projectTaskDependencyBlockedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  blockedByTaskId: taskIdSchema,
  blockedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_DEPENDENCY_BLOCKED');

export type ProjectTaskDependencyBlockedEventPayload = z.infer<
  typeof projectTaskDependencyBlockedEventPayloadSchema
>;

export const projectTaskDependencyUnblockedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  unblockedByTaskId: taskIdSchema,
  unblockedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_DEPENDENCY_UNBLOCKED');

export type ProjectTaskDependencyUnblockedEventPayload = z.infer<
  typeof projectTaskDependencyUnblockedEventPayloadSchema
>;

export const projectApprovalRequestedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  approvalId: z.string().guid(),
  projectId: projectIdSchema,
  approvalType: z.string().min(1),
  requestedByUserId: userIdSchema.optional(),
  requestedAt: z.string().datetime().optional(),
  notes: z.string().optional(),
}).describe('Payload for PROJECT_APPROVAL_REQUESTED');

export type ProjectApprovalRequestedEventPayload = z.infer<typeof projectApprovalRequestedEventPayloadSchema>;

export const projectApprovalGrantedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  approvalId: z.string().guid(),
  projectId: projectIdSchema,
  approvalType: z.string().min(1),
  approvedByUserId: userIdSchema.optional(),
  approvedAt: z.string().datetime().optional(),
  notes: z.string().optional(),
}).describe('Payload for PROJECT_APPROVAL_GRANTED');

export type ProjectApprovalGrantedEventPayload = z.infer<typeof projectApprovalGrantedEventPayloadSchema>;

export const projectApprovalRejectedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  approvalId: z.string().guid(),
  projectId: projectIdSchema,
  approvalType: z.string().min(1),
  rejectedByUserId: userIdSchema.optional(),
  rejectedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for PROJECT_APPROVAL_REJECTED');

export type ProjectApprovalRejectedEventPayload = z.infer<typeof projectApprovalRejectedEventPayloadSchema>;

// ---------------------------------------------------------------------------
// Legacy project events (still used in harness fixtures)
// ---------------------------------------------------------------------------

export const projectAssignedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  assignedToId: z.string().guid().optional(),
  assignedToType: assignedToTypeSchema.optional(),
  assignedByUserId: userIdSchema.optional(),
  assignedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_ASSIGNED');

export type ProjectAssignedEventPayload = z.infer<typeof projectAssignedEventPayloadSchema>;

export const projectClosedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  closedByUserId: userIdSchema.optional(),
  closedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for PROJECT_CLOSED');

export type ProjectClosedEventPayload = z.infer<typeof projectClosedEventPayloadSchema>;

export const projectTaskAdditionalAgentAssignedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  primaryAgentId: userIdSchema,
  additionalAgentId: userIdSchema,
  assignedByUserId: userIdSchema.optional(),
  assignedAt: z.string().datetime().optional(),
}).describe('Payload for PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED');

export type ProjectTaskAdditionalAgentAssignedEventPayload = z.infer<
  typeof projectTaskAdditionalAgentAssignedEventPayloadSchema
>;

export const taskCommentAddedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  taskCommentId: taskCommentIdSchema,
  commentContent: z.string().min(1),
  createdByUserId: userIdSchema.optional(),
  taskName: z.string().optional(),
}).describe('Payload for TASK_COMMENT_ADDED');

export type TaskCommentAddedEventPayload = z.infer<typeof taskCommentAddedEventPayloadSchema>;

export const taskCommentUpdatedEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  taskCommentId: taskCommentIdSchema,
  oldCommentContent: z.string().min(1).optional(),
  newCommentContent: z.string().min(1),
  updatedByUserId: userIdSchema.optional(),
  taskName: z.string().optional(),
}).describe('Payload for TASK_COMMENT_UPDATED');

export type TaskCommentUpdatedEventPayload = z.infer<typeof taskCommentUpdatedEventPayloadSchema>;

const projectBillingStatusSchema = z.enum(['pending', 'ready', 'held', 'approved', 'invoiced', 'canceled']);

const projectBillingPaymentStateSchema = z.enum(['outstanding', 'satisfied', 'replacement_needed']);

export const projectMilestoneReadyEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  entryId: uuidSchema('Project billing schedule entry ID'),
  description: z.string().min(1),
  computedAmount: z.number().int().nonnegative(),
  trigger: z.enum(['phase', 'date', 'manual']),
}).describe('Payload for PROJECT_MILESTONE_READY');

export const projectBudgetThresholdReachedEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  threshold: z.number().int().nonnegative(),
  billed: z.number().int().nonnegative(),
  cap: z.number().int().nonnegative(),
}).describe('Payload for PROJECT_BUDGET_THRESHOLD_REACHED');

export const projectBudgetExceededEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  invoiceId: uuidSchema('Invoice ID'),
  billed: z.number().int().nonnegative(),
  attempted: z.number().int().positive(),
  cap: z.number().int().nonnegative(),
  writtenDown: z.number().int().positive(),
}).describe('Payload for PROJECT_BUDGET_EXCEEDED');

export const projectBillingConfigEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  configId: uuidSchema('Project billing configuration ID'),
  billingModel: z.enum(['fixed_price', 'time_and_materials']),
  invoiceMode: z.enum(['recurring', 'standalone']),
  userId: userIdSchema.optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
}).describe('Payload for project billing configuration lifecycle events');

export const projectBillingScheduleEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  configId: uuidSchema('Project billing configuration ID'),
  entryId: uuidSchema('Project billing schedule entry ID'),
  description: z.string().min(1),
  status: projectBillingStatusSchema,
  previousStatus: projectBillingStatusSchema.nullable().optional(),
  requiresPaymentBeforeWork: z.boolean(),
  userId: userIdSchema.optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
}).describe('Payload for project billing schedule lifecycle events');

export const projectBillingPaymentStatusEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  configId: uuidSchema('Project billing configuration ID'),
  entryId: uuidSchema('Project billing schedule entry ID'),
  invoiceId: uuidSchema('Invoice ID'),
  previousState: projectBillingPaymentStateSchema,
  newState: projectBillingPaymentStateSchema,
  previousInvoiceStatus: z.string().min(1),
  newInvoiceStatus: z.string().min(1),
  requiresPaymentBeforeWork: z.literal(true),
  userId: userIdSchema.optional(),
}).describe('Payload for PROJECT_BILLING_PAYMENT_STATUS_CHANGED');

export const projectExternalLinkEventPayloadSchema = BaseDomainEventPayloadSchema.extend({
  projectId: projectIdSchema,
  entityType: z.literal('project'),
  ...externalLinkEventFields,
  userId: userIdSchema.optional(),
}).describe('Payload for project external link events (ADDED/UPDATED/REMOVED)');

export type ProjectExternalLinkEventPayload = z.infer<typeof projectExternalLinkEventPayloadSchema>;

export const projectTaskExternalLinkEventPayloadSchema = TaskDomainEventPayloadSchema.extend({
  taskId: taskIdSchema,
  projectId: projectIdSchema,
  entityType: z.enum(['project_task', 'project_task_comment']),
  ...externalLinkEventFields,
  userId: userIdSchema.optional(),
}).describe('Payload for project task external link events (ADDED/UPDATED/REMOVED)');

export type ProjectTaskExternalLinkEventPayload = z.infer<typeof projectTaskExternalLinkEventPayloadSchema>;
