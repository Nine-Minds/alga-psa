import { z } from 'zod';
import { withWorkflowPicker } from '../../jsonSchemaMetadata';
import { collaborationActorReferenceSchema } from '../collaborationActorSchemas';
import {
  BaseDomainEventPayloadSchema,
  changesSchema,
  entityIdSchema,
  ticketRecurrenceSchema,
  updatedFieldsSchema,
  uuidSchema,
  writeOriginField,
} from './commonEventPayloadSchemas';

/**
 * Ticket event payloads for workflow runtime v2 simulation and validation.
 *
 * Notes:
 * - Payloads follow PRD conventions: tenantId + occurredAt required; actor fields optional.
 * - These are intentionally higher-level and stable; they can be expanded/versioned as needed.
 */

const TicketDomainEventPayloadSchema = BaseDomainEventPayloadSchema.extend(writeOriginField);

const ticketIdSchema = entityIdSchema('Ticket ID', 'ticket');
const userIdSchema = entityIdSchema('User ID', 'user');
const contactIdSchema = entityIdSchema('Contact ID', 'contact');
const assigneeIdSchema = (label: string) => entityIdSchema(label, 'user-or-team');
const statusIdSchema = (label: string) => withWorkflowPicker(z.string().min(1), label, 'ticket-status');
const priorityIdSchema = (label: string) => withWorkflowPicker(z.string().min(1), label, 'ticket-priority');
const messageIdSchema = uuidSchema('Message ID');
const noteIdSchema = uuidSchema('Note ID');
const timeEntryIdSchema = uuidSchema('Time Entry ID');
const assigneeTypeSchema = z.enum(['user', 'team']).describe('Assignee type');
const notificationSuppressionPayloadFields = {
  suppressContactNotifications: z
    .boolean()
    .default(false)
    .describe('Skip contact-facing ticket notifications for this operation'),
  suppressInternalNotifications: z
    .boolean()
    .default(false)
    .describe('Skip internal staff ticket notifications for this operation'),
};

export const ticketRequesterFieldsSchema = {
  clientName: z.string().optional().describe('Name of the ticket client, when one is set'),
  contactName: z.string().optional().describe('Name of the ticket contact, when one is set'),
  senderEmail: z.string().optional().describe('Email of the person the ticket came from (inbound sender or contact email)'),
  requesterName: z.string().optional().describe('Best display label for who the ticket is from: contact name, else sender email, else client name'),
};

export const ticketCreatedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  ...ticketRequesterFieldsSchema,
  createdByUserId: userIdSchema.optional().describe('User who created the ticket'),
  actorUserId: userIdSchema.optional().describe('Actor User ID (preferred)'),
  createdAt: z.string().optional().describe('Created timestamp (ISO 8601)'),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
  externalLinks: z.array(z.record(z.string(), z.unknown())).optional()
    .describe('Ticket-level external links created with the ticket'),
  dueDate: z.string().datetime({ offset: true }).nullable().optional()
    .describe('Ticket due date (ISO 8601 instant); null when the ticket has none'),
  ticketOrigin: z.enum(['internal', 'client_portal', 'inbound_email', 'api', 'recurring']).or(z.string()).optional()
    .describe('Where the ticket came from (internal, client_portal, inbound_email, api, recurring)'),
  recurrence: ticketRecurrenceSchema.optional(),
  ...notificationSuppressionPayloadFields,
}).describe('Payload for TICKET_CREATED');

export type TicketCreatedEventPayload = z.infer<typeof ticketCreatedEventPayloadSchema>;

export const ticketExternalLinkEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  linkId: uuidSchema('Link ID'),
  entityType: z.enum(['ticket', 'comment']),
  entityId: z.string().min(1),
  system: z.string().min(1),
  externalId: z.string().min(1),
  externalParentId: z.string().nullable().optional(),
  realm: z.string().nullable().optional()
    .describe('Site the external record belongs to (for example a repository); part of its identity'),
  relationship: z.enum(['origin', 'mirror', 'reference']),
  userId: userIdSchema.optional(),
}).describe('Payload for ticket external link events (ADDED/UPDATED/REMOVED)');

export type TicketExternalLinkEventPayload = z.infer<typeof ticketExternalLinkEventPayloadSchema>;

export const ticketAssignedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  assignedToUserId: userIdSchema.optional().describe('Deprecated: user assigned to the ticket'),
  assignedByUserId: userIdSchema.optional().describe('User who performed the assignment'),
  previousAssigneeId: assigneeIdSchema('Previous assignee ID').optional(),
  previousAssigneeType: assigneeTypeSchema.optional(),
  newAssigneeId: assigneeIdSchema('New assignee ID').optional(),
  newAssigneeType: assigneeTypeSchema.optional(),
  assignedAt: z.string().optional().describe('Assigned timestamp (ISO 8601)'),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
  ...notificationSuppressionPayloadFields,
}).describe('Payload for TICKET_ASSIGNED');

export type TicketAssignedEventPayload = z.infer<typeof ticketAssignedEventPayloadSchema>;

export const ticketClosedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  closedByUserId: userIdSchema.optional().describe('User who closed the ticket'),
  closedAt: z.string().optional().describe('Closed timestamp (ISO 8601)'),
  reason: z.string().optional().describe('Optional close reason'),
  closingCommentIds: z.array(uuidSchema('Comment ID')).optional().describe(
    'Comments written with this close (resolution, public and internal closing notes) whose own comment email is suppressed because this close email carries them. Their files, inline images and one-off Cc/Bcc belong to THIS close; a resolution posted earlier already had its own email, so it is not named here',
  ),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
  ...notificationSuppressionPayloadFields,
}).describe('Payload for TICKET_CLOSED');

export type TicketClosedEventPayload = z.infer<typeof ticketClosedEventPayloadSchema>;

export const ticketUpdatedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  updatedByUserId: userIdSchema.optional().describe('User who updated the ticket'),
  updatedFields: updatedFieldsSchema,
  changes: changesSchema,
  ...notificationSuppressionPayloadFields,
  contactNotificationCarriedByComment: z
    .boolean()
    .optional()
    .describe(
      'Why contact notifications are suppressed: a customer-visible comment published in the same transaction carries the customer copy of this update. Consumers preserve the explicit suppression even if comment-email settings change',
    ),
  contactGroupOnly: z
    .boolean()
    .optional()
    .describe(
      'True when the update changed nothing but the contact group the ticket is shared with. Nobody is notified of such an update. `changes` does not list every changed field, so this cannot be derived from it',
    ),
}).describe('Payload for TICKET_UPDATED');

export type TicketUpdatedEventPayload = z.infer<typeof ticketUpdatedEventPayloadSchema>;

export const ticketResponseStateChangedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  previousResponseState: z.string().nullable().optional().describe('Previous response state (null on first transition)'),
  newResponseState: z.string().nullable().optional().describe('New response state (null when cleared)'),
}).describe('Payload for TICKET_RESPONSE_STATE_CHANGED');

export type TicketResponseStateChangedEventPayload = z.infer<
  typeof ticketResponseStateChangedEventPayloadSchema
>;

export const ticketStatusChangedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ...notificationSuppressionPayloadFields,
  ticketId: ticketIdSchema,
  previousStatusId: statusIdSchema('Previous status ID'),
  newStatusId: statusIdSchema('New status ID'),
  reason: z.string().optional(),
  changedAt: z.string().datetime().optional().describe('Timestamp when status changed (ISO 8601)'),
}).describe('Payload for TICKET_STATUS_CHANGED');

export type TicketStatusChangedEventPayload = z.infer<typeof ticketStatusChangedEventPayloadSchema>;

export const ticketPriorityChangedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  previousPriorityId: priorityIdSchema('Previous priority ID'),
  newPriorityId: priorityIdSchema('New priority ID'),
  reason: z.string().optional(),
  changedAt: z.string().datetime().optional().describe('Timestamp when priority changed (ISO 8601)'),
}).describe('Payload for TICKET_PRIORITY_CHANGED');

export type TicketPriorityChangedEventPayload = z.infer<typeof ticketPriorityChangedEventPayloadSchema>;

export const ticketUnassignedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  previousAssigneeId: assigneeIdSchema('Previous assignee ID'),
  previousAssigneeType: assigneeTypeSchema.describe('Previous assignee type'),
  newAssigneeId: assigneeIdSchema('New assignee ID (typically absent after unassignment)').optional(),
  newAssigneeType: assigneeTypeSchema.optional().describe('New assignee type (typically absent after unassignment)'),
  unassignedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for TICKET_UNASSIGNED');

export type TicketUnassignedEventPayload = z.infer<typeof ticketUnassignedEventPayloadSchema>;

export const ticketReopenedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  previousStatusId: statusIdSchema('Previous status ID'),
  newStatusId: statusIdSchema('New status ID'),
  reopenedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for TICKET_REOPENED');

export type TicketReopenedEventPayload = z.infer<typeof ticketReopenedEventPayloadSchema>;

export const ticketMergedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  sourceTicketId: ticketIdSchema.describe('Source ticket ID'),
  targetTicketId: ticketIdSchema.describe('Target ticket ID'),
  mergedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for TICKET_MERGED');

export type TicketMergedEventPayload = z.infer<typeof ticketMergedEventPayloadSchema>;

export const ticketSplitEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  originalTicketId: ticketIdSchema.describe('Original ticket ID'),
  newTicketIds: z.array(ticketIdSchema).min(1).describe('New ticket IDs'),
  splitAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for TICKET_SPLIT');

export type TicketSplitEventPayload = z.infer<typeof ticketSplitEventPayloadSchema>;

export const ticketTagsChangedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  addedTagIds: z.array(z.string().guid()).optional(),
  removedTagIds: z.array(z.string().guid()).optional(),
  changedAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_TAGS_CHANGED');

export type TicketTagsChangedEventPayload = z.infer<typeof ticketTagsChangedEventPayloadSchema>;

export const ticketQueueChangedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  previousBoardId: entityIdSchema('Previous board ID', 'board').optional(),
  newBoardId: entityIdSchema('New board ID', 'board').optional(),
  changedAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_QUEUE_CHANGED');

export type TicketQueueChangedEventPayload = z.infer<typeof ticketQueueChangedEventPayloadSchema>;

export const ticketEscalatedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  fromQueueId: z.string().guid().optional(),
  toQueueId: z.string().guid().optional(),
  escalatedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for TICKET_ESCALATED');

export type TicketEscalatedEventPayload = z.infer<typeof ticketEscalatedEventPayloadSchema>;

const visibilitySchema = z.enum(['public', 'internal']).describe('Message visibility');
const messageChannelSchema = z.enum(['email', 'portal', 'ui', 'api']).describe('Message channel');
const authorTypeSchema = z.enum(['user', 'contact', 'collaborator']).describe('Author type');

/** Shared by both authorship branches below. */
const ticketMessageAddedCommonShape = {
  ticketId: ticketIdSchema,
  messageId: messageIdSchema,
  visibility: visibilitySchema,
  audience: z.enum(['requester', 'shared_it', 'organization_private']).optional(),
  channel: messageChannelSchema,
  createdAt: z.string().datetime().optional(),
  attachmentsCount: z.number().int().nonnegative().optional(),
};

/**
 * Authorship is a discriminated union, not a flat object with a cross-field
 * refinement, because the refinement could not be expressed in the published
 * JSON Schema: a local message requires `authorId`, but `authorId` was declared
 * optional, so nothing reading the catalog -- including this repo's own example
 * generator and any external workflow consumer -- could derive a payload that
 * validates. The union carries the requirement structurally, so the JSON Schema
 * says it too.
 */
const ticketMessageAddedLocalSchema = TicketDomainEventPayloadSchema.extend({
  ...ticketMessageAddedCommonShape,
  authorType: z.enum(['user', 'contact']),
  authorId: z.string().guid().describe('Owner-local author ID (user/contact)'),
  authorReference: z.undefined().optional().describe('A local message has no collaboration author'),
});

const ticketMessageAddedCollaboratorSchema = TicketDomainEventPayloadSchema.extend({
  ...ticketMessageAddedCommonShape,
  authorType: z.literal('collaborator'),
  authorId: z.undefined().optional().describe('A foreign message has no owner-local author'),
  authorReference: collaborationActorReferenceSchema,
});

export const ticketMessageAddedEventPayloadSchema = z.discriminatedUnion('authorType', [
  ticketMessageAddedLocalSchema,
  ticketMessageAddedCollaboratorSchema,
]).superRefine((payload, context) => {
  const fail = (message: string) => context.addIssue({ code: z.ZodIssueCode.custom, message });
  if (payload.audience && (payload.visibility === 'public') !== (payload.audience === 'requester')) fail('Message visibility must match its audience');
  if (payload.authorType === 'collaborator') {
    if (payload.actorType !== 'COLLABORATOR' || !payload.actorReference ||
        payload.authorReference.ownerTenantId !== payload.tenantId || !payload.audience || payload.audience === 'organization_private') fail('A foreign message requires qualified shared authorship');
    else if (Object.keys(payload.authorReference).some(key => payload.authorReference![key as keyof typeof payload.authorReference] !== payload.actorReference![key as keyof typeof payload.actorReference])) fail('Message author and actor must agree');
  } else if (payload.actorType === 'COLLABORATOR') fail('A local message requires a local author');
}).describe('Payload for TICKET_MESSAGE_ADDED');

export type TicketMessageAddedEventPayload = z.infer<typeof ticketMessageAddedEventPayloadSchema>;

export const ticketCustomerRepliedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  messageId: messageIdSchema,
  contactId: contactIdSchema,
  channel: messageChannelSchema,
  receivedAt: z.string().datetime().optional(),
  attachmentsCount: z.number().int().nonnegative().optional(),
}).describe('Payload for TICKET_CUSTOMER_REPLIED');

export type TicketCustomerRepliedEventPayload = z.infer<typeof ticketCustomerRepliedEventPayloadSchema>;

export const ticketInternalNoteAddedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  noteId: noteIdSchema,
  audience: z.enum(['shared_it', 'organization_private']).optional(),
  createdAt: z.string().datetime().optional(),
}).superRefine((payload, context) => {
  if (payload.actorType === 'COLLABORATOR' && payload.audience !== 'shared_it') context.addIssue({ code: z.ZodIssueCode.custom, message: 'A foreign internal note requires the shared IT audience' });
}).describe('Payload for TICKET_INTERNAL_NOTE_ADDED');

export type TicketInternalNoteAddedEventPayload = z.infer<
  typeof ticketInternalNoteAddedEventPayloadSchema
>;

export const ticketTimeEntryAddedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  timeEntryId: timeEntryIdSchema,
  minutes: z.number().int().positive(),
  billable: z.boolean(),
  createdAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_TIME_ENTRY_ADDED');

export type TicketTimeEntryAddedEventPayload = z.infer<typeof ticketTimeEntryAddedEventPayloadSchema>;

const slaStageSchema = z.enum(['response', 'resolution', 'custom']).describe('SLA stage');

export const ticketSlaStageEnteredEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  slaPolicyId: z.string().guid(),
  stage: slaStageSchema,
  enteredAt: z.string().datetime().optional(),
  targetAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_SLA_STAGE_ENTERED');

export type TicketSlaStageEnteredEventPayload = z.infer<typeof ticketSlaStageEnteredEventPayloadSchema>;

export const ticketSlaStageMetEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  slaPolicyId: z.string().guid(),
  stage: slaStageSchema,
  metAt: z.string().datetime().optional(),
  targetAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_SLA_STAGE_MET');

export type TicketSlaStageMetEventPayload = z.infer<typeof ticketSlaStageMetEventPayloadSchema>;

export const ticketSlaStageBreachedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  slaPolicyId: z.string().guid(),
  stage: slaStageSchema,
  breachedAt: z.string().datetime().optional(),
  targetAt: z.string().datetime().optional(),
  overdueBySeconds: z.number().int().nonnegative().optional(),
}).describe('Payload for TICKET_SLA_STAGE_BREACHED');

export type TicketSlaStageBreachedEventPayload = z.infer<
  typeof ticketSlaStageBreachedEventPayloadSchema
>;

export const ticketApprovalRequestedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  approvalRequestId: z.string().guid(),
  approvalType: z.string().min(1),
  requestedByUserId: userIdSchema.optional(),
  requestedAt: z.string().datetime().optional(),
  notes: z.string().optional(),
}).describe('Payload for TICKET_APPROVAL_REQUESTED');

export type TicketApprovalRequestedEventPayload = z.infer<typeof ticketApprovalRequestedEventPayloadSchema>;

export const ticketApprovalGrantedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  approvalRequestId: z.string().guid(),
  approvedByUserId: userIdSchema.optional(),
  approvedAt: z.string().datetime().optional(),
  conditions: z.unknown().optional(),
}).describe('Payload for TICKET_APPROVAL_GRANTED');

export type TicketApprovalGrantedEventPayload = z.infer<typeof ticketApprovalGrantedEventPayloadSchema>;

export const ticketApprovalRejectedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  approvalRequestId: z.string().guid(),
  rejectedByUserId: userIdSchema.optional(),
  rejectedAt: z.string().datetime().optional(),
  reason: z.string().optional(),
}).describe('Payload for TICKET_APPROVAL_REJECTED');

export type TicketApprovalRejectedEventPayload = z.infer<typeof ticketApprovalRejectedEventPayloadSchema>;

// ---------------------------------------------------------------------------
// Legacy ticket events (still used in harness fixtures)
// ---------------------------------------------------------------------------

export const ticketCommentAddedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  commentId: z.string().guid().optional(),
  visibility: z.enum(['public', 'internal']).optional(),
  authorId: z.string().guid().optional(),
  authorType: z.enum(['user', 'contact']).optional(),
  createdAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_COMMENT_ADDED');

export type TicketCommentAddedEventPayload = z.infer<typeof ticketCommentAddedEventPayloadSchema>;

export const ticketConversationMessageAddedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  conversationId: uuidSchema('Conversation ID'),
  messageId: messageIdSchema,
  threadId: uuidSchema('Thread ID'),
  kind: z.enum(['internal', 'email']).describe('Conversation kind'),
  audience: z.enum(['organization_private', 'shared_it']).describe('Conversation audience'),
  direction: z.enum(['internal', 'inbound', 'outbound']).describe('Message direction'),
  authorType: z.enum(['internal', 'client', 'contact', 'system', 'unknown', 'ai']).describe('Comment author type'),
}).strict().describe('A message was published in a named ticket conversation');

export type TicketConversationMessageAddedEventPayload = z.infer<typeof ticketConversationMessageAddedEventPayloadSchema>;

export const ticketAdditionalAgentAssignedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  primaryAgentId: userIdSchema,
  additionalAgentId: userIdSchema,
  assignedByUserId: userIdSchema.optional(),
  assignedAt: z.string().datetime().optional(),
}).describe('Payload for TICKET_ADDITIONAL_AGENT_ASSIGNED');

export type TicketAdditionalAgentAssignedEventPayload = z.infer<typeof ticketAdditionalAgentAssignedEventPayloadSchema>;

export const ticketAutoCloseWarningEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: z.string().describe('Ticket ID'),
  ticketNumber: z.string().describe('Ticket number'),
  title: z.string().describe('Ticket title'),
  scheduledCloseAt: z.string().describe('Scheduled auto-close timestamp (ISO 8601)'),
  contactNameId: z.string().nullable().optional().describe('Associated contact ID'),
  assignedTo: z.string().nullable().optional().describe('Assigned user ID'),
  enteredBy: z.string().nullable().optional().describe('User who entered the ticket'),
}).describe('Payload for TICKET_AUTO_CLOSE_WARNING');

export type TicketAutoCloseWarningEventPayload = z.infer<typeof ticketAutoCloseWarningEventPayloadSchema>;

export const ticketSlaThresholdReachedEventPayloadSchema = TicketDomainEventPayloadSchema.extend({
  ticketId: ticketIdSchema,
  phase: z.enum(['response', 'resolution']).describe('SLA phase'),
  thresholdPercent: z.number().int().min(0).max(100).describe('Threshold percentage reached (e.g., 50, 75, 90, 100)'),
}).describe('Payload for TICKET_SLA_THRESHOLD_REACHED');

export type TicketSlaThresholdReachedEventPayload = z.infer<typeof ticketSlaThresholdReachedEventPayloadSchema>;
