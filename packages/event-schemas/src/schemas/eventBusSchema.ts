import {
  quoteSentEventPayloadSchema,
  quoteViewedEventPayloadSchema,
  quoteApprovedEventPayloadSchema,
  quoteAcceptedEventPayloadSchema,
  quoteRejectedEventPayloadSchema,
  quoteExpiredEventPayloadSchema,
  quoteConvertedEventPayloadSchema,
  quoteConversionRevertedEventPayloadSchema,
  quoteSupersededEventPayloadSchema,
  quoteCancelledEventPayloadSchema,
} from './domain/quoteEventSchemas';
import { serviceRequestSubmittedEventPayloadSchema } from './domain/serviceRequestEventSchemas';
import { z } from 'zod';
import { collaborationActorPayloadIssue, collaborationActorReferenceSchema } from './collaborationActorSchemas';
import { actorTypeSchema, writeOriginField } from './domain/commonEventPayloadSchemas';
import {
  EXTENSION_EVENT_TYPES,
  EXTENSION_PAYLOAD_SCHEMAS,
  assertEventExtensionsCompose,
  type ExtensionEventType,
} from './extensions';
import {
  emailProviderConnectedEventPayloadSchema,
  emailProviderDisconnectedEventPayloadSchema,
  inboundEmailReceivedEventPayloadSchema,
} from './domain/emailWorkflowSchemas';
import {
  appointmentAssignedEventPayloadSchema,
  appointmentCanceledEventPayloadSchema,
  appointmentCompletedEventPayloadSchema,
  appointmentCreatedEventPayloadSchema,
  appointmentNoShowEventPayloadSchema,
  appointmentRescheduledEventPayloadSchema,
  capacityThresholdReachedEventPayloadSchema,
  scheduleBlockCreatedEventPayloadSchema,
  scheduleBlockDeletedEventPayloadSchema,
  technicianArrivedEventPayloadSchema,
  technicianCheckedOutEventPayloadSchema,
  technicianDispatchedEventPayloadSchema,
  technicianEnRouteEventPayloadSchema,
} from './domain/schedulingEventSchemas';
import {
  projectApprovalGrantedEventPayloadSchema,
  projectApprovalRejectedEventPayloadSchema,
  projectApprovalRequestedEventPayloadSchema,
  projectCreatedEventPayloadSchema,
  projectStatusChangedEventPayloadSchema,
  projectTaskAssignedEventPayloadSchema as workflowProjectTaskAssignedEventPayloadSchema,
  projectTaskCompletedEventPayloadSchema,
  projectTaskCreatedEventPayloadSchema,
  projectTaskDependencyBlockedEventPayloadSchema,
  projectTaskDependencyUnblockedEventPayloadSchema,
  projectTaskStatusChangedEventPayloadSchema,
  projectTaskUnassignedEventPayloadSchema,
  projectExternalLinkEventPayloadSchema,
  projectTaskChecklistUpdatedEventPayloadSchema,
  projectTaskExternalLinkEventPayloadSchema,
  projectUpdatedEventPayloadSchema,
} from './domain/projectEventSchemas';
import {
  contractCreatedEventPayloadSchema,
  contractRenewalUpcomingEventPayloadSchema,
  contractStatusChangedEventPayloadSchema,
  contractUpdatedEventPayloadSchema,
  creditExpiringEventPayloadSchema,
  hourBlockExpiringEventPayloadSchema,
  creditNoteAppliedEventPayloadSchema,
  creditNoteCreatedEventPayloadSchema,
  creditNoteVoidedEventPayloadSchema,
  invoiceDueDateChangedEventPayloadSchema,
  invoiceFinalizedEventPayloadSchema,
  invoiceGeneratedEventPayloadSchema,
  invoiceNumberAssignedEventPayloadSchema,
  invoiceOverdueEventPayloadSchema,
  invoiceSentEventPayloadSchema,
  invoiceStatusChangedEventPayloadSchema,
  invoiceWrittenOffEventPayloadSchema,
  paymentAppliedEventPayloadSchema,
  paymentFailedEventPayloadSchema,
  paymentRecordedEventPayloadSchema,
  paymentRefundedEventPayloadSchema,
  paymentReversedEventPayloadSchema,
  prepaidBalanceAlertScanRequestedEventPayloadSchema,
  prepaidBlockUsageChangedEventPayloadSchema,
  recurringBillingRunCompletedEventPayloadSchema,
  recurringBillingRunFailedEventPayloadSchema,
  recurringBillingRunStartedEventPayloadSchema,
} from './domain/billingEventSchemas';
import {
  clientAnniversaryUpcomingEventPayloadSchema,
  clientArchivedEventPayloadSchema,
  clientCreatedEventPayloadSchema,
  clientDeletedEventPayloadSchema,
  clientLocationCreatedEventPayloadSchema,
  clientLocationUpdatedEventPayloadSchema,
  clientLocationDeactivatedEventPayloadSchema,
  clientLocationDeletedEventPayloadSchema,
  clientMergedEventPayloadSchema,
  clientOwnerAssignedEventPayloadSchema,
  clientStatusChangedEventPayloadSchema,
  clientUpdatedEventPayloadSchema,
  contactArchivedEventPayloadSchema,
  contactCreatedEventPayloadSchema,
  contactDeletedEventPayloadSchema,
  contactMergedEventPayloadSchema,
  contactPrimarySetEventPayloadSchema,
  contactUpdatedEventPayloadSchema,
  interactionLoggedEventPayloadSchema,
  noteCreatedEventPayloadSchema,
  tagAppliedEventPayloadSchema,
  tagDefinitionCreatedEventPayloadSchema,
  tagDefinitionUpdatedEventPayloadSchema,
  tagRemovedEventPayloadSchema,
} from './domain/crmEventSchemas';
import {
  opportunityCreatedEventPayloadSchema,
  opportunityEscalatedEventPayloadSchema,
  opportunityNextActionOverdueEventPayloadSchema,
  opportunityStageChangedEventPayloadSchema,
  opportunityStalledEventPayloadSchema,
  opportunityStatusChangedEventPayloadSchema,
  opportunitySuggestionCreatedEventPayloadSchema,
} from './domain/opportunityEventSchemas';
import {
  documentAssociatedEventPayloadSchema,
  documentDeletedEventPayloadSchema,
  documentDetachedEventPayloadSchema,
  documentGeneratedEventPayloadSchema,
  documentSignatureExpiredEventPayloadSchema,
  documentSignatureRequestedEventPayloadSchema,
  documentSignedEventPayloadSchema,
  documentUpdatedEventPayloadSchema,
  documentUploadedEventPayloadSchema,
  kbArticleEventPayloadSchema,
} from './domain/documentEventSchemas';
import {
  csatAlertTriggeredEventPayloadSchema,
  emailBouncedEventPayloadSchema,
  emailComplaintReceivedEventPayloadSchema,
  emailDeliveredEventPayloadSchema,
  emailUnsubscribedEventPayloadSchema,
  inboundEmailReplyReceivedEventPayloadSchema,
  notificationDeliveredEventPayloadSchema,
  notificationFailedEventPayloadSchema,
  notificationReadEventPayloadSchema,
  notificationSentEventPayloadSchema,
  outboundEmailFailedEventPayloadSchema,
  outboundEmailQueuedEventPayloadSchema,
  outboundEmailSentEventPayloadSchema,
  surveyExpiredEventPayloadSchema,
  surveyReminderSentEventPayloadSchema,
  surveyResponseReceivedEventPayloadSchema,
  surveySentEventPayloadSchema,
  workflowInAppNotificationCreatedEventPayloadSchema,
} from './domain/communicationsEventSchemas';
import {
  externalMappingChangedEventPayloadSchema,
  integrationConnectedEventPayloadSchema,
  integrationDisconnectedEventPayloadSchema,
  integrationSyncCompletedEventPayloadSchema,
  integrationSyncFailedEventPayloadSchema,
  integrationSyncStartedEventPayloadSchema,
  integrationTokenExpiringEventPayloadSchema,
  integrationTokenRefreshFailedEventPayloadSchema,
  integrationWebhookReceivedEventPayloadSchema,
} from './domain/integrationEventSchemas';
import {
  marketplaceIssueOpenedEventPayloadSchema,
  marketplaceRenewalWindowDueEventPayloadSchema,
} from './domain/marketplaceEventSchemas';
import {
  assetAssignedEventPayloadSchema,
  assetCheckedInEventPayloadSchema,
  assetCheckedOutEventPayloadSchema,
  assetCreatedEventPayloadSchema,
  assetCustodyChangedEventPayloadSchema,
  assetUnassignedEventPayloadSchema,
  assetUpdatedEventPayloadSchema,
  assetWarrantyExpiringEventPayloadSchema,
  checkoutAcceptedEventPayloadSchema,
  checkoutApprovedEventPayloadSchema,
  checkoutCheckinRequestedEventPayloadSchema,
  checkoutDeclinedEventPayloadSchema,
  assetCheckinDueEventPayloadSchema,
  checkoutRejectedEventPayloadSchema,
  checkoutRequestedEventPayloadSchema,
  fileUploadedEventPayloadSchema,
  mediaProcessingFailedEventPayloadSchema,
  mediaProcessingSucceededEventPayloadSchema,
} from './domain/assetMediaEventSchemas';
import { maintenanceJobRequestedEventPayloadSchema } from './domain/maintenanceEventSchemas';
import { inboundEmailProviderAutoPausedEventPayloadSchema, inboundEmailQuarantinedEventPayloadSchema } from './domain/inboundEmailEventSchemas';
import {
  ticketApprovalGrantedEventPayloadSchema,
  ticketApprovalRejectedEventPayloadSchema,
  ticketApprovalRequestedEventPayloadSchema,
  ticketAssignedEventPayloadSchema,
  ticketAutoCloseWarningEventPayloadSchema,
  ticketClosedEventPayloadSchema,
  ticketConversationMessageAddedEventPayloadSchema,
  ticketCreatedEventPayloadSchema,
  ticketCustomerRepliedEventPayloadSchema,
  ticketEscalatedEventPayloadSchema,
  ticketExternalLinkEventPayloadSchema,
  ticketInternalNoteAddedEventPayloadSchema,
  ticketMergedEventPayloadSchema,
  ticketMessageAddedEventPayloadSchema,
  ticketPriorityChangedEventPayloadSchema,
  ticketQueueChangedEventPayloadSchema,
  ticketReopenedEventPayloadSchema,
  ticketResponseStateChangedEventPayloadSchema,
  ticketSlaStageBreachedEventPayloadSchema,
  ticketSlaStageEnteredEventPayloadSchema,
  ticketSlaStageMetEventPayloadSchema,
  ticketSlaThresholdReachedEventPayloadSchema,
  ticketSplitEventPayloadSchema,
  ticketStatusChangedEventPayloadSchema,
  ticketTagsChangedEventPayloadSchema,
  ticketTimeEntryAddedEventPayloadSchema,
  ticketUnassignedEventPayloadSchema,
  ticketUpdatedEventPayloadSchema,
} from './domain/ticketEventSchemas';
import {
  inventoryCountApprovedEventPayloadSchema,
  inventoryCountSubmittedEventPayloadSchema,
  inventoryPoReceivedEventPayloadSchema,
  inventoryPurchaseOrderCreatedEventPayloadSchema,
  inventoryPurchaseOrderDeletedEventPayloadSchema,
  inventoryPurchaseOrderUpdatedEventPayloadSchema,
  inventoryRmaCreatedEventPayloadSchema,
  inventoryRmaUpdatedEventPayloadSchema,
  inventorySalesOrderCreatedEventPayloadSchema,
  inventorySalesOrderDeletedEventPayloadSchema,
  inventorySalesOrderUpdatedEventPayloadSchema,
  inventorySoFulfilledEventPayloadSchema,
  inventoryStockLowEventPayloadSchema,
  inventoryStockUnitSearchEventPayloadSchema,
  inventoryTransferDispatchedEventPayloadSchema,
  inventoryTransferReceivedEventPayloadSchema,
} from './domain/inventoryEventSchemas';

// Define event types
const CORE_EVENT_TYPES = [
  // Tickets (existing + legacy)
  'TICKET_CREATED',
  'TICKET_UPDATED',
  'TICKET_CLOSED',
  'TICKET_AUTO_CLOSE_WARNING',
  // Maintenance / system (worker emits; server subscriber runs the handler)
  'MAINTENANCE_JOB_REQUESTED',
  // Inbound email (worker emits after atomic auth-failure auto-pause; server
  // subscriber delivers admin notifications)
  'INBOUND_EMAIL_PROVIDER_AUTO_PAUSED',
  // Inbound email quarantined (row already persisted; subscriber notifies admins)
  'INBOUND_EMAIL_QUARANTINED',
  'TICKET_ASSIGNED',
  'TICKET_ADDITIONAL_AGENT_ASSIGNED',
  'TICKET_COMMENT_ADDED',
  'TICKET_CONVERSATION_MESSAGE_ADDED',
  'TICKET_COMMENT_UPDATED',
  'TICKET_COMMENT_DELETED',
  'TICKET_DELETED',
  'TICKET_RESPONSE_STATE_CHANGED',

  // Tickets (domain expansion)
  'TICKET_STATUS_CHANGED',
  'TICKET_PRIORITY_CHANGED',
  'TICKET_UNASSIGNED',
  'TICKET_REOPENED',
  'TICKET_ESCALATED',
  'TICKET_QUEUE_CHANGED',
  'TICKET_MERGED',
  'TICKET_SPLIT',
  'TICKET_TAGS_CHANGED',
  'TICKET_MESSAGE_ADDED',
  'TICKET_CUSTOMER_REPLIED',
  'TICKET_INTERNAL_NOTE_ADDED',
  'TICKET_TIME_ENTRY_ADDED',
  'TICKET_SLA_STAGE_ENTERED',
  'TICKET_SLA_STAGE_MET',
  'TICKET_SLA_STAGE_BREACHED',
  'TICKET_SLA_THRESHOLD_REACHED',
  'TICKET_APPROVAL_REQUESTED',
  'TICKET_APPROVAL_GRANTED',
  'TICKET_APPROVAL_REJECTED',
  'TICKET_EXTERNAL_LINK_ADDED',
  'TICKET_EXTERNAL_LINK_UPDATED',
  'TICKET_EXTERNAL_LINK_REMOVED',

  // Scheduling (legacy requests)
  'APPOINTMENT_REQUEST_CREATED',
  'APPOINTMENT_REQUEST_APPROVED',
  'APPOINTMENT_REQUEST_DECLINED',
  'APPOINTMENT_REQUEST_CANCELLED',

  // Scheduling (existing schedule entries)
  'SCHEDULE_ENTRY_CREATED',
  'SCHEDULE_ENTRY_UPDATED',
  'SCHEDULE_ENTRY_DELETED',

  // Scheduling (shared calendars)
  'CALENDAR_SHARE_GRANTED',

  // Scheduling (domain expansion)
  'APPOINTMENT_CREATED',
  'APPOINTMENT_RESCHEDULED',
  'APPOINTMENT_CANCELED',
  'APPOINTMENT_COMPLETED',
  'APPOINTMENT_NO_SHOW',
  'APPOINTMENT_ASSIGNED',
  'SCHEDULE_BLOCK_CREATED',
  'SCHEDULE_BLOCK_DELETED',
  'CAPACITY_THRESHOLD_REACHED',
  'TECHNICIAN_DISPATCHED',
  'TECHNICIAN_EN_ROUTE',
  'TECHNICIAN_ARRIVED',
  'TECHNICIAN_CHECKED_OUT',

  // Projects (existing + legacy)
  'PROJECT_CREATED',
  'PROJECT_UPDATED',
  'PROJECT_CLOSED',
  'PROJECT_DELETED',
  'PROJECT_ASSIGNED',
  'PROJECT_PHASE_CREATED',
  'PROJECT_PHASE_UPDATED',
  'PROJECT_PHASE_DELETED',
  'PROJECT_TASK_UPDATED',
  'PROJECT_TASK_DELETED',
  'PROJECT_TASK_ASSIGNED',
  'PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED',
  'TASK_COMMENT_ADDED',
  'TASK_COMMENT_UPDATED',
  'PROJECT_TASK_COMMENT_CREATED',
  'PROJECT_TASK_COMMENT_UPDATED',
  'PROJECT_TASK_COMMENT_DELETED',

  // Projects (domain expansion)
  'PROJECT_STATUS_CHANGED',
  'PROJECT_TASK_CREATED',
  'PROJECT_TASK_STATUS_CHANGED',
  'PROJECT_TASK_UNASSIGNED',
  'PROJECT_TASK_CHECKLIST_UPDATED',
  'PROJECT_EXTERNAL_LINK_ADDED',
  'PROJECT_EXTERNAL_LINK_UPDATED',
  'PROJECT_EXTERNAL_LINK_REMOVED',
  'PROJECT_TASK_EXTERNAL_LINK_ADDED',
  'PROJECT_TASK_EXTERNAL_LINK_UPDATED',
  'PROJECT_TASK_EXTERNAL_LINK_REMOVED',
  'PROJECT_TASK_COMPLETED',
  'PROJECT_TASK_DEPENDENCY_BLOCKED',
  'PROJECT_TASK_DEPENDENCY_UNBLOCKED',
  'PROJECT_APPROVAL_REQUESTED',
  'PROJECT_APPROVAL_GRANTED',
  'PROJECT_APPROVAL_REJECTED',
  'PROJECT_MILESTONE_READY',
  'PROJECT_BUDGET_THRESHOLD_REACHED',
  'PROJECT_BUDGET_EXCEEDED',
  'PROJECT_BILLING_CONFIG_CREATED',
  'PROJECT_BILLING_CONFIG_UPDATED',
  'PROJECT_BILLING_CONFIG_DELETED',
  'PROJECT_BILLING_SCHEDULE_ENTRY_CREATED',
  'PROJECT_BILLING_SCHEDULE_ENTRY_UPDATED',
  'PROJECT_BILLING_SCHEDULE_STATUS_CHANGED',
  'PROJECT_BILLING_SCHEDULE_ENTRY_DELETED',
  'PROJECT_BILLING_PAYMENT_STATUS_CHANGED',

  // Time entries (legacy)
  'TIME_ENTRY_CREATED',
  'TIME_ENTRY_UPDATED',
  'TIME_ENTRY_DELETED',
  'TIME_ENTRY_SUBMITTED',
  'TIME_ENTRY_APPROVED',
  'TIME_ENTRY_CHANGES_REQUESTED',

  // Billing (existing + legacy)
  'INVOICE_CREATED',
  'INVOICE_UPDATED',
  'INVOICE_DELETED',
  'INVOICE_GENERATED',
  'INVOICE_FINALIZED',
  'INVOICE_ITEM_CREATED',
  'INVOICE_ITEM_UPDATED',
  'INVOICE_ITEM_DELETED',
  'INVOICE_ANNOTATION_CREATED',
  'INVOICE_ANNOTATION_UPDATED',
  'INVOICE_ANNOTATION_DELETED',

  // Billing (domain expansion)
  'INVOICE_SENT',
  'INVOICE_STATUS_CHANGED',
  'INVOICE_DUE_DATE_CHANGED',
  'INVOICE_OVERDUE',
  'INVOICE_WRITTEN_OFF',
  'INVOICE_NUMBER_ASSIGNED',
  'PAYMENT_RECORDED',
  'PAYMENT_APPLIED',
  'PAYMENT_FAILED',
  'PAYMENT_REFUNDED',
  'PAYMENT_REVERSED',
  'CREDIT_NOTE_CREATED',
  'CREDIT_NOTE_APPLIED',
  'CREDIT_NOTE_VOIDED',
  'CREDIT_EXPIRING',
  'PREPAID_BALANCE_ALERT_SCAN_REQUESTED',
  'PREPAID_BLOCK_USAGE_CHANGED',
  'HOUR_BLOCK_EXPIRING',
  'CONTRACT_CREATED',
  'CONTRACT_UPDATED',
  'CONTRACT_DELETED',
  'CONTRACT_STATUS_CHANGED',
  'CONTRACT_RENEWAL_UPCOMING',
  'CLIENT_CONTRACT_CREATED',
  'CLIENT_CONTRACT_UPDATED',
  'CLIENT_CONTRACT_DELETED',
  'RECURRING_BILLING_RUN_STARTED',
  'RECURRING_BILLING_RUN_COMPLETED',
  'RECURRING_BILLING_RUN_FAILED',

  // CRM (domain expansion)
  'CLIENT_ANNIVERSARY_UPCOMING',
  'CLIENT_CREATED',
  'CLIENT_UPDATED',
  'CLIENT_STATUS_CHANGED',
  'CLIENT_OWNER_ASSIGNED',
  'CLIENT_MERGED',
  'CLIENT_ARCHIVED',
  'CLIENT_DELETED',
  'QUOTE_SENT',
  'QUOTE_VIEWED',
  'QUOTE_APPROVED',
  'QUOTE_ACCEPTED',
  'QUOTE_REJECTED',
  'QUOTE_EXPIRED',
  'QUOTE_CONVERTED',
  'QUOTE_CONVERSION_REVERTED',
  'QUOTE_SUPERSEDED',
  'QUOTE_CANCELLED',
  'CLIENT_LOCATION_CREATED',
  'CLIENT_LOCATION_UPDATED',
  'CLIENT_LOCATION_DEACTIVATED',
  'CLIENT_LOCATION_DELETED',
  'CONTACT_CREATED',
  'CONTACT_UPDATED',
  'CONTACT_PRIMARY_SET',
  'CONTACT_ARCHIVED',
  'CONTACT_DELETED',
  'CONTACT_MERGED',
  'INTERACTION_LOGGED',
  'INTERACTION_CREATED',
  'INTERACTION_UPDATED',
  'INTERACTION_DELETED',
  'NOTE_CREATED',
  'TAG_DEFINITION_CREATED',
  'TAG_DEFINITION_UPDATED',
  'TAG_DEFINITION_DELETED',
  'TAG_APPLIED',
  'TAG_REMOVED',
  'BOARD_CREATED',
  'BOARD_UPDATED',
  'BOARD_DELETED',
  'CATEGORY_CREATED',
  'CATEGORY_UPDATED',
  'CATEGORY_DELETED',
  'STATUS_CREATED',
  'STATUS_UPDATED',
  'STATUS_DELETED',

  // Opportunities
  'OPPORTUNITY_CREATED',
  'OPPORTUNITY_STAGE_CHANGED',
  'OPPORTUNITY_STATUS_CHANGED',
  'OPPORTUNITY_STALLED',
  'OPPORTUNITY_ESCALATED',
  'OPPORTUNITY_NEXT_ACTION_OVERDUE',
  'OPPORTUNITY_SUGGESTION_CREATED',

  // Users
  'USER_CREATED',
  'USER_UPDATED',
  'USER_DELETED',
  'USER_ROLES_UPDATED',

  // Documents (domain expansion)
  'DOCUMENT_UPLOADED',
  'DOCUMENT_UPDATED',
  'DOCUMENT_DELETED',
  'DOCUMENT_ASSOCIATED',
  'DOCUMENT_DETACHED',
  'DOCUMENT_GENERATED',
  'DOCUMENT_SIGNATURE_REQUESTED',
  'DOCUMENT_SIGNED',
  'DOCUMENT_SIGNATURE_EXPIRED',
  'KB_ARTICLE_CREATED',
  'KB_ARTICLE_UPDATED',
  'KB_ARTICLE_DELETED',
  'SERVICE_CATALOG_CREATED',
  'SERVICE_CATALOG_UPDATED',
  'SERVICE_CATALOG_DELETED',
  'SERVICE_REQUEST_SUBMISSION_CREATED',
  'SERVICE_REQUEST_SUBMISSION_UPDATED',
  'SERVICE_REQUEST_SUBMISSION_DELETED',
  'SERVICE_REQUEST_SUBMITTED',
  'SERVICE_REQUEST_DEFINITION_CREATED',
  'SERVICE_REQUEST_DEFINITION_UPDATED',
  'SERVICE_REQUEST_DEFINITION_DELETED',
  'WORKFLOW_TASK_CREATED',
  'WORKFLOW_TASK_UPDATED',
  'WORKFLOW_TASK_DELETED',
  'WORKFLOW_TASK_ASSIGNMENT_CHANGED',

  // Email providers + inbound email (already present)
  'INBOUND_EMAIL_RECEIVED',
  'EMAIL_PROVIDER_CONNECTED',
  'EMAIL_PROVIDER_DISCONNECTED',

  // Email (domain expansion)
  'INBOUND_EMAIL_REPLY_RECEIVED',
  'OUTBOUND_EMAIL_QUEUED',
  'OUTBOUND_EMAIL_SENT',
  'OUTBOUND_EMAIL_FAILED',
  'EMAIL_DELIVERED',
  'EMAIL_BOUNCED',
  'EMAIL_COMPLAINT_RECEIVED',
  'EMAIL_UNSUBSCRIBED',

  // Notifications (domain expansion)
  'NOTIFICATION_SENT',
  'NOTIFICATION_DELIVERED',
  'NOTIFICATION_FAILED',
  'NOTIFICATION_READ',
  // Workflow in-app notification created in worker runtime; server subscriber broadcasts & pushes
  'WORKFLOW_IN_APP_NOTIFICATION_CREATED',

  // Surveys/CSAT (legacy + domain expansion)
  'SURVEY_INVITATION_SENT',
  'SURVEY_RESPONSE_SUBMITTED',
  'SURVEY_NEGATIVE_RESPONSE',
  'SURVEY_SENT',
  'SURVEY_RESPONSE_RECEIVED',
  'SURVEY_REMINDER_SENT',
  'SURVEY_EXPIRED',
  'CSAT_ALERT_TRIGGERED',

  // Integrations (existing)
  'ACCOUNTING_EXPORT_COMPLETED',
  'ACCOUNTING_EXPORT_FAILED',
  'CALENDAR_SYNC_STARTED',
  'CALENDAR_SYNC_COMPLETED',
  'CALENDAR_SYNC_FAILED',
  'CALENDAR_CONFLICT_DETECTED',

  // Integrations (domain expansion)
  'INTEGRATION_SYNC_STARTED',
  'INTEGRATION_SYNC_COMPLETED',
  'INTEGRATION_SYNC_FAILED',
  'INTEGRATION_WEBHOOK_RECEIVED',
  'INTEGRATION_CONNECTED',
  'INTEGRATION_DISCONNECTED',
  'INTEGRATION_TOKEN_EXPIRING',
  'INTEGRATION_TOKEN_REFRESH_FAILED',
  'EXTERNAL_MAPPING_CHANGED',
  'MARKETPLACE_ISSUE_OPENED',
  'MARKETPLACE_RENEWAL_WINDOW_DUE',

  // Messaging + mentions (legacy)
  'MESSAGE_SENT',
  'USER_MENTIONED_IN_DOCUMENT',

  // Assets + media (domain expansion)
  'ASSET_CREATED',
  'ASSET_UPDATED',
  'ASSET_DELETED',
  'ASSET_ASSIGNED',
  'ASSET_UNASSIGNED',
  'ASSET_WARRANTY_EXPIRING',
  'ASSET_CUSTODY_CHANGED',
  'ASSET_CHECKED_OUT',
  'ASSET_CHECKED_IN',
  'CHECKOUT_REQUESTED',
  'CHECKOUT_APPROVED',
  'CHECKOUT_REJECTED',
  'CHECKOUT_CHECKIN_REQUESTED',
  'CHECKOUT_ACCEPTED',
  'CHECKOUT_DECLINED',
  'ASSET_CHECKIN_DUE',
  'FILE_UPLOADED',
  'MEDIA_PROCESSING_SUCCEEDED',
  'MEDIA_PROCESSING_FAILED',

  // RMM Integration Events
  'RMM_DEVICE_CREATED',
  'RMM_DEVICE_UPDATED',
  'RMM_DEVICE_DELETED',
  'RMM_DEVICE_ONLINE',
  'RMM_DEVICE_OFFLINE',
  'RMM_ALERT_TRIGGERED',
  'RMM_ALERT_RESOLVED',
  'RMM_SYNC_STARTED',
  'RMM_SYNC_COMPLETED',
  'RMM_SYNC_FAILED',
  'RMM_WEBHOOK_RECEIVED',

  // Inventory
  'INVENTORY_STOCK_LOW',
  'INVENTORY_PO_RECEIVED',
  'INVENTORY_SO_FULFILLED',
  'INVENTORY_RMA_CREATED',
  'INVENTORY_RMA_UPDATED',
  'INVENTORY_SALES_ORDER_CREATED',
  'INVENTORY_SALES_ORDER_UPDATED',
  'INVENTORY_SALES_ORDER_DELETED',
  'INVENTORY_PURCHASE_ORDER_CREATED',
  'INVENTORY_PURCHASE_ORDER_UPDATED',
  'INVENTORY_PURCHASE_ORDER_DELETED',
  'INVENTORY_STOCK_UNIT_CREATED',
  'INVENTORY_STOCK_UNIT_UPDATED',
  'INVENTORY_STOCK_UNIT_DELETED',
  'INVENTORY_TRANSFER_DISPATCHED',
  'INVENTORY_TRANSFER_RECEIVED',
  'INVENTORY_COUNT_SUBMITTED',
  'INVENTORY_COUNT_APPROVED',

  // Generic events
  'CUSTOM_EVENT',
  'UNKNOWN',
] as const satisfies readonly [string, ...string[]];

// An extension may add event types, never redeclare one: a collision with a core
// name fails here at compile time and in assertEventExtensionsCompose at load.
type AssertNoCoreCollision<T extends never> = T;
export type EventExtensionCoreCollisions = AssertNoCoreCollision<
  Extract<ExtensionEventType, (typeof CORE_EVENT_TYPES)[number]>
>;
assertEventExtensionsCompose(CORE_EVENT_TYPES);

// Core plus extension event types; the extension list is empty natively.
export const EVENT_TYPES = [...CORE_EVENT_TYPES, ...EXTENSION_EVENT_TYPES] as const satisfies readonly [
  string,
  ...string[],
];

export const EventTypeEnum = z.enum(EVENT_TYPES);

export type EventType = z.infer<typeof EventTypeEnum>;

// Base payload schema with tenant information
export const BasePayloadSchema = z.object({
  actorType: actorTypeSchema.optional(),
  actorReference: collaborationActorReferenceSchema.optional(),
  tenantId: z.string().guid(),
});

/** Base of the ticket, project task and task comment payloads, which also say where the change came from. */
const BaseWriteOriginPayloadSchema = BasePayloadSchema.extend(writeOriginField);

const TicketNotificationSuppressionSchema = {
  suppressContactNotifications: z.boolean().optional().default(false),
  suppressInternalNotifications: z.boolean().optional().default(false),
};

// Base event schema
export const BaseEventSchema = z.object({
  id: z.string().guid(),
  eventType: EventTypeEnum,
  timestamp: z.string().datetime(),
  payload: z.unknown().optional(),
});

// Ticket event payload schema
export const TicketEventPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  ticketId: z.string().guid(),
  // Acting user. Present only when a user acted; see actorType. Never a substitute id.
  // (TICKET_ASSIGNED requires it and means the assignee: TicketAssignedLegacyPayloadSchema.)
  userId: z.string().guid().optional(),
  assignedByUserId: z.string().guid().optional(), // The user who performed the action
  // Declared so the legacy branch keeps them: consumers receive the parsed object.
  actorType: actorTypeSchema.optional(),
  actorUserId: z.string().guid().optional(),
  actorContactId: z.string().guid().optional(),
  occurredAt: z.string().optional(),
  commentId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  externalLinks: z.array(z.record(z.string(), z.unknown())).optional(),
  ...TicketNotificationSuppressionSchema,
  comment: z.object({
    id: z.string().guid(),
    content: z.string(),
    author: z.string(),
    isInternal: z.boolean().optional(),
    authorType: z.enum(['internal', 'client', 'unknown']).optional(),
  }).optional(),
});

// Ticket additional agent event payload schema
export const TicketAdditionalAgentPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  ticketId: z.string().guid(),
  primaryAgentId: z.string().guid(),      // Existing primary agent
  additionalAgentId: z.string().guid(),   // New additional agent
  assignedByUserId: z.string().guid(),    // Who performed the action
  ...TicketNotificationSuppressionSchema,
});

// Project event payload schema
export const ProjectEventPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  userId: z.string().guid(),
  changes: z.record(z.string(), z.unknown()).optional(),
  assignedTo: z.string().guid().optional(),
});

export const ProjectClosedPayloadSchema = ProjectEventPayloadSchema.extend({
  changes: z.object({
    status: z.object({
      is_closed: z.literal(true),
    }),
  }),
});

export const ProjectPhaseEventPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  phaseId: z.string().guid(),
  userId: z.string().guid().optional(),
  timestamp: z.string().datetime().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
});

export const ProjectMilestoneReadyPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  entryId: z.string().guid(),
  description: z.string().min(1),
  computedAmount: z.number().int().nonnegative(),
  trigger: z.enum(['phase', 'date', 'manual']),
});

export const ProjectBudgetThresholdReachedPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  threshold: z.number().int().nonnegative(),
  billed: z.number().int().nonnegative(),
  cap: z.number().int().nonnegative(),
});

export const ProjectBudgetExceededPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  invoiceId: z.string().guid(),
  billed: z.number().int().nonnegative(),
  attempted: z.number().int().positive(),
  cap: z.number().int().nonnegative(),
  writtenDown: z.number().int().positive(),
});

export const ProjectBillingConfigEventPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  configId: z.string().guid(),
  billingModel: z.enum(['fixed_price', 'time_and_materials']),
  invoiceMode: z.enum(['recurring', 'standalone']),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
});

export const ProjectBillingScheduleEventPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  configId: z.string().guid(),
  entryId: z.string().guid(),
  description: z.string().min(1),
  status: z.enum(['pending', 'ready', 'held', 'approved', 'invoiced', 'canceled']),
  previousStatus: z.enum(['pending', 'ready', 'held', 'approved', 'invoiced', 'canceled']).nullable().optional(),
  requiresPaymentBeforeWork: z.boolean(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
});

const ProjectBillingPaymentStateSchema = z.enum([
  'outstanding',
  'satisfied',
  'replacement_needed',
]);

export const ProjectBillingPaymentStatusEventPayloadSchema = BasePayloadSchema.extend({
  projectId: z.string().guid(),
  configId: z.string().guid(),
  entryId: z.string().guid(),
  invoiceId: z.string().guid(),
  previousState: ProjectBillingPaymentStateSchema,
  newState: ProjectBillingPaymentStateSchema,
  previousInvoiceStatus: z.string().min(1),
  newInvoiceStatus: z.string().min(1),
  requiresPaymentBeforeWork: z.literal(true),
  userId: z.string().guid().optional(),
});

// Project task event payload schema
export const ProjectTaskEventPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  projectId: z.string().guid(),
  taskId: z.string().guid(),
  assignedToId: z.string().guid(),
  assignedToType: z.enum(['user', 'team']),
  assignedByUserId: z.string().guid().optional(),
  assignedByName: z.string().optional(),
  assignedAt: z.string().datetime().optional(),
});

// Project task additional agent event payload schema
export const ProjectTaskAdditionalAgentPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  projectId: z.string().guid(),
  taskId: z.string().guid(),
  primaryAgentId: z.string().guid(),      // Existing primary agent
  additionalAgentId: z.string().guid(),   // New additional agent
  assignedByUserId: z.string().guid(),    // Who performed the action
});

export const ProjectTaskSearchEventPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  projectId: z.string().guid(),
  taskId: z.string().guid(),
  // Optional: the task's (destination) phase. Carried so webhook/workflow
  // consumers can react to phase moves without re-querying.
  phaseId: z.string().guid().optional(),
  userId: z.string().guid().optional(),
  timestamp: z.string().datetime().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
});

/** The task as it was just before its row was removed: consumers cannot read it back. */
export const ProjectTaskDeletedSnapshotSchema = z.object({
  taskId: z.string().guid(),
  taskName: z.string().nullable(),
  description: z.string().nullable(),
  wbsCode: z.string().nullable(),
  projectId: z.string().guid(),
  projectName: z.string().nullable(),
  clientId: z.string().guid().nullable(),
  clientName: z.string().nullable(),
  phaseId: z.string().guid().nullable(),
  phaseName: z.string().nullable(),
  statusId: z.string().guid().nullable(),
  statusName: z.string().nullable(),
  isClosed: z.boolean(),
  assignedTo: z.string().guid().nullable(),
  assignedToName: z.string().nullable(),
  assignedTeamId: z.string().guid().nullable(),
  estimatedHours: z.number().nullable(),
  actualHours: z.number().nullable(),
  startDate: z.string().nullable(),
  dueDate: z.string().nullable(),
  priorityId: z.string().guid().nullable(),
  priorityName: z.string().nullable(),
});

export type ProjectTaskDeletedSnapshot = z.infer<typeof ProjectTaskDeletedSnapshotSchema>;

export const ProjectTaskDeletedPayloadSchema = ProjectTaskSearchEventPayloadSchema.extend({
  task: ProjectTaskDeletedSnapshotSchema.optional(),
});

// Task comment event payload schemas
export const TaskCommentAddedPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  taskId: z.string().guid(),
  projectId: z.string().guid(),
  userId: z.string().guid(), // User who created the comment
  taskCommentId: z.string().guid(),
  taskName: z.string(),
  commentContent: z.string(), // BlockNote JSON with embedded mentions
  isUpdate: z.boolean().optional(), // Always false for ADDED
});

export const TaskCommentUpdatedPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  taskId: z.string().guid(),
  projectId: z.string().guid(),
  userId: z.string().guid(), // User who updated the comment
  taskCommentId: z.string().guid(),
  taskName: z.string(),
  oldCommentContent: z.string(), // Old BlockNote JSON
  newCommentContent: z.string(), // New BlockNote JSON
  isUpdate: z.boolean().optional(), // Always true for UPDATED
});

export const TaskCommentDeletedPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  taskId: z.string().guid(),
  projectId: z.string().guid(),
  userId: z.string().guid().optional(),
  taskCommentId: z.string().guid(),
  // The thread row can be gone with the comment, so its identity and audience travel with the event.
  threadId: z.string().guid().nullable().optional(),
  parentCommentId: z.string().guid().nullable().optional(),
  collaborationAudience: z.string().nullable().optional(),
  taskName: z.string().optional(),
  timestamp: z.string().datetime().optional(),
});

// Ticket comment delete event payload schema.
// commentId is top-level so the search index subscriber's extractObjectId can resolve it.
export const TicketCommentDeletedPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  ticketId: z.string().guid(),
  commentId: z.string().guid(),
  userId: z.string().guid().optional(),
  isInternal: z.boolean().optional(),
});

// Ticket comment update event payload schema
export const TicketCommentUpdatedPayloadSchema = TicketEventPayloadSchema.extend({
  oldComment: z.object({
    id: z.string().guid(),
    content: z.string(),
    author: z.string(),
    isInternal: z.boolean().optional(),
  }).optional(),
  newComment: z.object({
    id: z.string().guid(),
    content: z.string(),
    author: z.string(),
    isInternal: z.boolean().optional(),
  }).optional(),
});

// Time entry event payload schema
export const TimeEntryEventPayloadSchema = BasePayloadSchema.extend({
  timeEntryId: z.string().guid(),
  userId: z.string().guid().optional(),
  workItemId: z.string().nullable().optional(),
  workItemType: z.string().nullable().optional(),
  approvedBy: z.string().guid().optional(),
  requestedBy: z.string().guid().optional(),
  reason: z.string().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

// Invoice event payload schema
export const InvoiceEventPayloadSchema = BasePayloadSchema.extend({
  invoiceId: z.string().guid(),
  clientId: z.string().guid(),
  userId: z.string().guid(),
  amount: z.number(),
});

export const InvoiceSearchEventPayloadSchema = BasePayloadSchema.extend({
  invoiceId: z.string().guid(),
  clientId: z.string().guid().optional(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const InvoiceItemEventPayloadSchema = BasePayloadSchema.extend({
  invoiceId: z.string().guid(),
  itemId: z.string().guid(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const InvoiceAnnotationEventPayloadSchema = BasePayloadSchema.extend({
  invoiceId: z.string().guid(),
  annotationId: z.string().guid(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const ContractSearchEventPayloadSchema = BasePayloadSchema.extend({
  contractId: z.string().guid(),
  clientId: z.string().guid().optional(),
  userId: z.string().guid().optional(),
  status: z.string().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const ClientContractEventPayloadSchema = BasePayloadSchema.extend({
  clientContractId: z.string().guid(),
  contractId: z.string().guid(),
  clientId: z.string().guid(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const AssetDeletedPayloadSchema = BasePayloadSchema.extend({
  assetId: z.string().guid(),
  clientId: z.string().guid().optional(),
  userId: z.string().guid().optional(),
  timestamp: z.string().datetime().optional(),
});

export const ServiceCatalogEventPayloadSchema = BasePayloadSchema.extend({
  serviceId: z.string().guid(),
  userId: z.string().guid().optional(),
  itemKind: z.enum(['service', 'product']).optional(),
  changedFields: z.array(z.string()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const ServiceRequestSubmissionEventPayloadSchema = BasePayloadSchema.extend({
  submissionId: z.string().guid(),
  definitionId: z.string().guid().optional(),
  clientId: z.string().guid().optional(),
  requesterUserId: z.string().guid().optional(),
  executionStatus: z.string().optional(),
  changedFields: z.array(z.string()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const ServiceRequestDefinitionEventPayloadSchema = BasePayloadSchema.extend({
  definitionId: z.string().guid(),
  userId: z.string().guid().optional(),
  lifecycleState: z.string().optional(),
  changedFields: z.array(z.string()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const WorkflowTaskEventPayloadSchema = BasePayloadSchema.extend({
  taskId: z.string().min(1),
  userId: z.string().guid().optional(),
  status: z.string().optional(),
  assignedUserIds: z.array(z.string().guid()).optional(),
  changedFields: z.array(z.string()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const InteractionEventPayloadSchema = BasePayloadSchema.extend({
  interactionId: z.string().guid(),
  clientId: z.string().guid().optional(),
  contactId: z.string().guid().optional(),
  userId: z.string().guid().optional(),
  changedFields: z.array(z.string()).optional(),
  timestamp: z.string().datetime().optional(),
});

// Client event payload schema
export const ClientEventPayloadSchema = BasePayloadSchema.extend({
  clientId: z.string().guid(),
  userId: z.string().guid().optional(), // User might not always be available for system-triggered events
  changes: z.record(z.string(), z.unknown()).optional(), // Details of what changed
});

export const UserEventPayloadSchema = BasePayloadSchema.extend({
  userId: z.string().guid(),
  userType: z.enum(['internal', 'client', 'service']).optional(),
  email: z.string().email().optional(),
  changedFields: z.array(z.string()).optional(),
  roleIds: z.array(z.string().guid()).optional(),
  actorUserId: z.string().guid().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  deletedAt: z.string().datetime().optional(),
});

// Custom event payload schema for test events
export const CustomEventPayloadSchema = BasePayloadSchema.extend({
  userId: z.string().optional(),
  eventName: z.string().optional(),
}).catchall(z.unknown()); // Allow any additional properties

// Inbound email event payload schema
export const InboundEmailEventPayloadSchema = BasePayloadSchema.extend({
  providerId: z.string(),
  emailData: z.object({
    id: z.string(),
    subject: z.string(),
    from: z.object({
      email: z.string().email(),
      name: z.string().optional(),
    }),
    to: z.array(z.object({
      email: z.string().email(),
      name: z.string().optional(),
    })),
    body: z.object({
      text: z.string(),
      html: z.string().optional(),
    }),
    receivedAt: z.string().datetime(),
    attachments: z.array(z.object({
      id: z.string(),
      name: z.string(),
      contentType: z.string(),
      size: z.number(),
      contentId: z.string().optional(),
      isInline: z.boolean().optional(),
      content: z.string().optional(),
    })).optional(),
    threadId: z.string().optional(),
    inReplyTo: z.string().optional(),
    references: z.array(z.string()).optional(),
    rawMime: z.string().optional(),
    rawMimeBase64: z.string().optional(),
    sourceMimeBase64: z.string().optional(),
    rawSourceBase64: z.string().optional(),
    ingressSkipReasons: z.array(z.object({
      type: z.enum(['attachment', 'raw_mime']),
      reason: z.enum([
        'attachment_over_max_bytes',
        'attachment_count_exceeded',
        'attachment_total_bytes_exceeded',
        'raw_mime_over_max_bytes',
      ]),
      attachmentId: z.string().optional(),
      attachmentName: z.string().optional(),
      size: z.number(),
      cap: z.number(),
    })).optional(),
  }),
});

export const AccountingExportEventPayloadSchema = BasePayloadSchema.extend({
  batchId: z.string().guid(),
  adapterType: z.string(),
  deliveredLineIds: z.array(z.string().guid()).optional(),
  error: z
    .object({
      message: z.string(),
      status: z.string().optional(),
      code: z.string().optional(),
    })
    .optional(),
});

// Schedule entry event payload schema
// Shared calendars: a user or team was granted (or had changed) access to a calendar.
export const CalendarShareGrantedPayloadSchema = BasePayloadSchema.extend({
  calendarId: z.string().guid(),
  calendarType: z.enum(['personal', 'group']),
  ownerUserId: z.string().guid().nullable(),
  calendarName: z.string().nullable().optional(),
  granteeType: z.enum(['user', 'team']),
  granteeId: z.string().guid(),
  accessLevel: z.enum(['free_busy', 'read', 'edit', 'manage']),
  grantedByUserId: z.string().guid(),
});

export const ScheduleEntryEventPayloadSchema = BasePayloadSchema.extend({
  entryId: z.string().guid(),
  userId: z.string().guid(),
  changes: z.record(z.string(), z.unknown()).optional(),
});

export const BoardEventPayloadSchema = BasePayloadSchema.extend({
  boardId: z.string().guid(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const CategoryEventPayloadSchema = BasePayloadSchema.extend({
  categoryId: z.string().guid(),
  boardId: z.string().guid().nullable().optional(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

// Status reference-data event payload. statusId is top-level so the search
// index subscriber's extractObjectId can resolve it on every STATUS_* event.
export const StatusEventPayloadSchema = BasePayloadSchema.extend({
  statusId: z.string().guid(),
  statusType: z.enum(['ticket', 'project', 'project_task', 'interaction']).optional(),
  boardId: z.string().guid().nullable().optional(),
  userId: z.string().guid().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
  timestamp: z.string().datetime().optional(),
});

export const TagDefinitionDeletedPayloadSchema = BasePayloadSchema.extend({
  tagId: z.string().guid(),
  userId: z.string().guid().optional(),
  timestamp: z.string().datetime().optional(),
});

// Calendar sync event payload schema
export const CalendarSyncEventPayloadSchema = BasePayloadSchema.extend({
  calendarProviderId: z.string().guid(),
  scheduleEntryId: z.string().guid().optional(),
  externalEventId: z.string().optional(),
  syncDirection: z.enum(['to_external', 'from_external', 'bidirectional']),
  error: z
    .object({
      message: z.string(),
      code: z.string().optional(),
    })
    .optional(),
});

// Calendar conflict event payload schema
export const CalendarConflictEventPayloadSchema = BasePayloadSchema.extend({
  mappingId: z.string().guid(),
  calendarProviderId: z.string().guid(),
  scheduleEntryId: z.string().guid(),
  externalEventId: z.string(),
  algaLastModified: z.string().datetime(),
  externalLastModified: z.string().datetime(),
});

export const SurveyInvitationSentPayloadSchema = BasePayloadSchema.extend({
  invitationId: z.string().guid(),
  ticketId: z.string().guid(),
  companyId: z.string().guid().optional(),
  contactId: z.string().guid().optional(),
  surveyTokenHash: z.string(),
});

export const SurveyResponseSubmittedPayloadSchema = BasePayloadSchema.extend({
  responseId: z.string().guid(),
  ticketId: z.string().guid().optional(),
  projectId: z.string().guid().optional(),
  companyId: z.string().guid().optional(),
  rating: z.number(),
  hasComment: z.boolean(),
}).refine(value => Boolean(value.ticketId) !== Boolean(value.projectId), { message: 'Exactly one survey subject is required' });

export const SurveyNegativeResponsePayloadSchema = BasePayloadSchema.extend({
  responseId: z.string().guid(),
  ticketId: z.string().guid().optional(),
  projectId: z.string().guid().optional(),
  ticketNumber: z.string().optional(),
  projectNumber: z.string().optional(),
  companyId: z.string().guid().optional(),
  companyName: z.string().optional(),
  contactName: z.string().optional(),
  rating: z.number(),
  comment: z.string().optional(),
  assignedTo: z.string().guid().optional(),
}).refine(value => Boolean(value.ticketId) !== Boolean(value.projectId), { message: 'Exactly one survey subject is required' })
  .refine(value => value.projectId
    ? value.projectNumber !== undefined && value.ticketNumber === undefined
    : value.ticketNumber !== undefined && value.projectNumber === undefined,
  { message: 'Survey subject number must match its subject type' });

export const TicketResponseStateChangedPayloadSchema = BaseWriteOriginPayloadSchema.extend({
  ticketId: z.string().guid(),
  userId: z.string().guid().nullable(),
  previousState: z.enum(['awaiting_client', 'awaiting_internal']).nullable(),
  newState: z.enum(['awaiting_client', 'awaiting_internal']).nullable(),
  trigger: z.enum(['comment', 'manual', 'close']),
});

export const AppointmentRequestEventPayloadSchema = BasePayloadSchema.extend({
  appointmentRequestId: z.string().guid(),
  clientId: z.string().guid().nullable().optional(),
  contactId: z.string().guid().nullable().optional(),
  clientUserId: z.string().guid().nullable().optional(),
  serviceId: z.string().guid(),
  serviceName: z.string(),
  requestedDate: z.string(),
  requestedTime: z.string(),
  requestedDuration: z.number(),
  preferredAssignedUserId: z.string().guid().optional(),
  isAuthenticated: z.boolean(),
  requesterName: z.string().nullable().optional(),
  requesterEmail: z.string(),
  requesterPhone: z.string().nullable().optional(),
  companyName: z.string().nullable().optional(),
  ticketId: z.string().guid().optional(),
  description: z.string().optional(),
  approvedByUserId: z.string().guid().optional(),
  assignedUserId: z.string().guid().optional(),
  scheduleEntryId: z.string().guid().optional(),
  declineReason: z.string().optional(),
});

// Document mention event payload schema
export const DocumentMentionPayloadSchema = BasePayloadSchema.extend({
  documentId: z.string().guid(),
  documentName: z.string(),
  userId: z.string().guid(), // User who updated the document
  content: z.string(), // Document content with mentions
  oldContent: z.unknown().optional(), // Can be array (BlockNote blocks) or string
  newContent: z.string().optional(),
  isUpdate: z.boolean().optional(),
  changes: z.record(z.string(), z.unknown()).optional(),
});

// Message sent event payload schema
export const MessageSentPayloadSchema = BasePayloadSchema.extend({
  messageId: z.string().guid(),
  senderId: z.string().guid(),
  recipientId: z.string().guid(),
  conversationId: z.string().guid().optional(),
  messagePreview: z.string(),
  senderName: z.string(),
});

// RMM Device event payload schema
export const RmmDeviceEventPayloadSchema = BasePayloadSchema.extend({
  integrationId: z.string().guid(),
  provider: z.string(), // 'ninjaone', etc.
  assetId: z.string().guid().optional(), // Alga asset ID if mapped
  externalDeviceId: z.string(),
  externalOrganizationId: z.string().optional(),
  deviceName: z.string().optional(),
  deviceType: z.string().optional(), // 'workstation', 'server', etc.
  changes: z.record(z.string(), z.unknown()).optional(),
});

// RMM Device status event payload schema
export const RmmDeviceStatusEventPayloadSchema = RmmDeviceEventPayloadSchema.extend({
  previousStatus: z.string().optional(),
  currentStatus: z.string(), // 'online', 'offline'
  lastSeenAt: z.string().datetime().optional(),
});

// RMM Alert event payload schema
export const RmmAlertEventPayloadSchema = BasePayloadSchema.extend({
  integrationId: z.string().guid(),
  provider: z.string(),
  alertId: z.string().guid(),
  externalAlertId: z.string(),
  externalDeviceId: z.string().optional(),
  assetId: z.string().guid().optional(),
  ticketId: z.string().guid().optional(),
  severity: z.string(), // 'critical', 'major', 'moderate', 'minor', 'none'
  priority: z.string().optional(),
  message: z.string().optional(),
  sourceType: z.string().optional(),
  alertClass: z.string().optional(),
  triggeredAt: z.string().datetime().optional(),
  resolvedAt: z.string().datetime().optional(),
});

// RMM Sync event payload schema
export const RmmSyncEventPayloadSchema = BasePayloadSchema.extend({
  integrationId: z.string().guid(),
  provider: z.string(),
  syncType: z.enum(['full', 'incremental', 'organizations', 'devices', 'alerts']),
  itemsProcessed: z.number().optional(),
  itemsCreated: z.number().optional(),
  itemsUpdated: z.number().optional(),
  itemsFailed: z.number().optional(),
  error: z.object({
    message: z.string(),
    code: z.string().optional(),
  }).optional(),
});

// RMM Webhook event payload schema
export const RmmWebhookEventPayloadSchema = BasePayloadSchema.extend({
  integrationId: z.string().guid(),
  provider: z.string(),
  webhookEventType: z.string(), // Provider-specific event type
  externalDeviceId: z.string().optional(),
  assetId: z.string().guid().optional(),
  rawPayload: z.record(z.string(), z.unknown()), // Full webhook payload for processing
});

// The legacy branch parses first and strips unknown keys, and with `userId` optional it matches
// domain payloads too. Give it the domain fields as optional extras (legacy definitions win on
// shared keys) so a domain payload parsed by it keeps fields like contactNameId or closedAt.
const withoutDefault = (schema: z.ZodType): z.ZodType => {
  const def = schema._zod.def as { type: string; innerType?: z.ZodType };
  return (def.type === 'default' || def.type === 'prefault') && def.innerType ? withoutDefault(def.innerType) : schema;
};

function legacyTicketUnion<D extends z.ZodObject>(domainSchema: D) {
  // Zod 4's .partial() would fill the domain defaults into a legacy payload; Zod 3 did not.
  const optionalDomain = domainSchema
    .extend(Object.fromEntries(Object.entries(domainSchema.shape).map(([key, field]) => [key, withoutDefault(field as z.ZodType)])))
    .partial();
  return z.union([optionalDomain.merge(TicketEventPayloadSchema), domainSchema]);
}
const TicketCreatedPayloadSchema = legacyTicketUnion(ticketCreatedEventPayloadSchema);
const TicketUpdatedPayloadSchema = legacyTicketUnion(ticketUpdatedEventPayloadSchema);
const TicketClosedPayloadSchema = legacyTicketUnion(ticketClosedEventPayloadSchema);
const TicketAutoCloseWarningPayloadSchema = legacyTicketUnion(ticketAutoCloseWarningEventPayloadSchema);
const MaintenanceJobRequestedPayloadSchema = maintenanceJobRequestedEventPayloadSchema;
const InboundEmailProviderAutoPausedPayloadSchema = inboundEmailProviderAutoPausedEventPayloadSchema;
const InboundEmailQuarantinedPayloadSchema = inboundEmailQuarantinedEventPayloadSchema;
// On TICKET_ASSIGNED `userId` is the assignee (the notification recipient), so it stays required.
export const TicketAssignedLegacyPayloadSchema = TicketEventPayloadSchema.extend({ userId: z.string().guid() });
const TicketAssignedPayloadSchema = z.union([TicketAssignedLegacyPayloadSchema, ticketAssignedEventPayloadSchema]);
const TicketResponseStateChangedPayloadSchemaV2 = z.union([
  TicketResponseStateChangedPayloadSchema,
  ticketResponseStateChangedEventPayloadSchema,
]);
const ProjectCreatedPayloadSchema = z.union([ProjectEventPayloadSchema, projectCreatedEventPayloadSchema]);
const ProjectUpdatedPayloadSchema = z.union([ProjectEventPayloadSchema, projectUpdatedEventPayloadSchema]);
const ProjectTaskAssignedPayloadSchema = z.union([
  ProjectTaskEventPayloadSchema,
  workflowProjectTaskAssignedEventPayloadSchema,
]);
const InvoiceGeneratedPayloadSchema = z.union([InvoiceEventPayloadSchema, invoiceGeneratedEventPayloadSchema]);
const InvoiceFinalizedPayloadSchema = z.union([InvoiceEventPayloadSchema, invoiceFinalizedEventPayloadSchema]);
const ContractCreatedPayloadSchema = z.union([contractCreatedEventPayloadSchema, ContractSearchEventPayloadSchema]);
const ContractUpdatedPayloadSchema = z.union([contractUpdatedEventPayloadSchema, ContractSearchEventPayloadSchema]);
const ContractStatusChangedPayloadSchema = z.union([contractStatusChangedEventPayloadSchema, ContractSearchEventPayloadSchema]);
const InboundEmailReceivedPayloadSchema = z.union([
  InboundEmailEventPayloadSchema,
  inboundEmailReceivedEventPayloadSchema,
]);

// Map event types to their payload schemas
/** Core payload schemas; `EventPayloadSchemas` hands out these same objects. */
export const CorePayloadSchemas = {
  // Tickets (existing + legacy)
  TICKET_CREATED: TicketCreatedPayloadSchema,
  TICKET_UPDATED: TicketUpdatedPayloadSchema,
  TICKET_CLOSED: TicketClosedPayloadSchema,
  TICKET_AUTO_CLOSE_WARNING: TicketAutoCloseWarningPayloadSchema,
  MAINTENANCE_JOB_REQUESTED: MaintenanceJobRequestedPayloadSchema,
  INBOUND_EMAIL_PROVIDER_AUTO_PAUSED: InboundEmailProviderAutoPausedPayloadSchema,
  INBOUND_EMAIL_QUARANTINED: InboundEmailQuarantinedPayloadSchema,
  TICKET_DELETED: TicketEventPayloadSchema,
  TICKET_ASSIGNED: TicketAssignedPayloadSchema,
  TICKET_ADDITIONAL_AGENT_ASSIGNED: TicketAdditionalAgentPayloadSchema,
  TICKET_COMMENT_ADDED: TicketEventPayloadSchema,
  TICKET_CONVERSATION_MESSAGE_ADDED: ticketConversationMessageAddedEventPayloadSchema,
  TICKET_COMMENT_UPDATED: TicketCommentUpdatedPayloadSchema,
  TICKET_COMMENT_DELETED: TicketCommentDeletedPayloadSchema,
  TICKET_RESPONSE_STATE_CHANGED: TicketResponseStateChangedPayloadSchemaV2,

  // Tickets (domain expansion)
  TICKET_STATUS_CHANGED: ticketStatusChangedEventPayloadSchema,
  TICKET_PRIORITY_CHANGED: ticketPriorityChangedEventPayloadSchema,
  TICKET_UNASSIGNED: ticketUnassignedEventPayloadSchema,
  TICKET_REOPENED: ticketReopenedEventPayloadSchema,
  TICKET_ESCALATED: ticketEscalatedEventPayloadSchema,
  TICKET_QUEUE_CHANGED: ticketQueueChangedEventPayloadSchema,
  TICKET_MERGED: ticketMergedEventPayloadSchema,
  TICKET_SPLIT: ticketSplitEventPayloadSchema,
  TICKET_TAGS_CHANGED: ticketTagsChangedEventPayloadSchema,
  TICKET_MESSAGE_ADDED: ticketMessageAddedEventPayloadSchema,
  TICKET_CUSTOMER_REPLIED: ticketCustomerRepliedEventPayloadSchema,
  TICKET_INTERNAL_NOTE_ADDED: ticketInternalNoteAddedEventPayloadSchema,
  TICKET_TIME_ENTRY_ADDED: ticketTimeEntryAddedEventPayloadSchema,
  TICKET_SLA_STAGE_ENTERED: ticketSlaStageEnteredEventPayloadSchema,
  TICKET_SLA_STAGE_MET: ticketSlaStageMetEventPayloadSchema,
  TICKET_SLA_STAGE_BREACHED: ticketSlaStageBreachedEventPayloadSchema,
  TICKET_SLA_THRESHOLD_REACHED: ticketSlaThresholdReachedEventPayloadSchema,
  TICKET_APPROVAL_REQUESTED: ticketApprovalRequestedEventPayloadSchema,
  TICKET_APPROVAL_GRANTED: ticketApprovalGrantedEventPayloadSchema,
  TICKET_APPROVAL_REJECTED: ticketApprovalRejectedEventPayloadSchema,
  TICKET_EXTERNAL_LINK_ADDED: ticketExternalLinkEventPayloadSchema,
  TICKET_EXTERNAL_LINK_UPDATED: ticketExternalLinkEventPayloadSchema,
  TICKET_EXTERNAL_LINK_REMOVED: ticketExternalLinkEventPayloadSchema,

  // Scheduling (legacy requests)
  APPOINTMENT_REQUEST_CREATED: AppointmentRequestEventPayloadSchema,
  APPOINTMENT_REQUEST_APPROVED: AppointmentRequestEventPayloadSchema,
  APPOINTMENT_REQUEST_DECLINED: AppointmentRequestEventPayloadSchema,
  APPOINTMENT_REQUEST_CANCELLED: AppointmentRequestEventPayloadSchema,

  // Scheduling (existing schedule entries)
  SCHEDULE_ENTRY_CREATED: ScheduleEntryEventPayloadSchema,
  SCHEDULE_ENTRY_UPDATED: ScheduleEntryEventPayloadSchema,
  SCHEDULE_ENTRY_DELETED: ScheduleEntryEventPayloadSchema,
  CALENDAR_SHARE_GRANTED: CalendarShareGrantedPayloadSchema,

  // Scheduling (domain expansion)
  APPOINTMENT_CREATED: appointmentCreatedEventPayloadSchema,
  APPOINTMENT_RESCHEDULED: appointmentRescheduledEventPayloadSchema,
  APPOINTMENT_CANCELED: appointmentCanceledEventPayloadSchema,
  APPOINTMENT_COMPLETED: appointmentCompletedEventPayloadSchema,
  APPOINTMENT_NO_SHOW: appointmentNoShowEventPayloadSchema,
  APPOINTMENT_ASSIGNED: appointmentAssignedEventPayloadSchema,
  SCHEDULE_BLOCK_CREATED: scheduleBlockCreatedEventPayloadSchema,
  SCHEDULE_BLOCK_DELETED: scheduleBlockDeletedEventPayloadSchema,
  CAPACITY_THRESHOLD_REACHED: capacityThresholdReachedEventPayloadSchema,
  TECHNICIAN_DISPATCHED: technicianDispatchedEventPayloadSchema,
  TECHNICIAN_EN_ROUTE: technicianEnRouteEventPayloadSchema,
  TECHNICIAN_ARRIVED: technicianArrivedEventPayloadSchema,
  TECHNICIAN_CHECKED_OUT: technicianCheckedOutEventPayloadSchema,

  // Projects (existing + legacy)
  PROJECT_CREATED: ProjectCreatedPayloadSchema,
  PROJECT_UPDATED: ProjectUpdatedPayloadSchema,
  PROJECT_CLOSED: ProjectClosedPayloadSchema,
  PROJECT_DELETED: ProjectEventPayloadSchema,
  PROJECT_ASSIGNED: ProjectEventPayloadSchema,
  PROJECT_PHASE_CREATED: ProjectPhaseEventPayloadSchema,
  PROJECT_PHASE_UPDATED: ProjectPhaseEventPayloadSchema,
  PROJECT_PHASE_DELETED: ProjectPhaseEventPayloadSchema,
  PROJECT_TASK_UPDATED: ProjectTaskSearchEventPayloadSchema,
  PROJECT_TASK_DELETED: ProjectTaskDeletedPayloadSchema,
  PROJECT_TASK_ASSIGNED: ProjectTaskAssignedPayloadSchema,
  PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED: ProjectTaskAdditionalAgentPayloadSchema,
  TASK_COMMENT_ADDED: TaskCommentAddedPayloadSchema,
  TASK_COMMENT_UPDATED: TaskCommentUpdatedPayloadSchema,
  PROJECT_TASK_COMMENT_CREATED: TaskCommentAddedPayloadSchema,
  PROJECT_TASK_COMMENT_UPDATED: TaskCommentUpdatedPayloadSchema,
  PROJECT_TASK_COMMENT_DELETED: TaskCommentDeletedPayloadSchema,

  // Projects (domain expansion)
  PROJECT_STATUS_CHANGED: projectStatusChangedEventPayloadSchema,
  PROJECT_TASK_CREATED: projectTaskCreatedEventPayloadSchema,
  PROJECT_TASK_STATUS_CHANGED: projectTaskStatusChangedEventPayloadSchema,
  PROJECT_TASK_UNASSIGNED: projectTaskUnassignedEventPayloadSchema,
  PROJECT_TASK_CHECKLIST_UPDATED: projectTaskChecklistUpdatedEventPayloadSchema,
  PROJECT_EXTERNAL_LINK_ADDED: projectExternalLinkEventPayloadSchema,
  PROJECT_EXTERNAL_LINK_UPDATED: projectExternalLinkEventPayloadSchema,
  PROJECT_EXTERNAL_LINK_REMOVED: projectExternalLinkEventPayloadSchema,
  PROJECT_TASK_EXTERNAL_LINK_ADDED: projectTaskExternalLinkEventPayloadSchema,
  PROJECT_TASK_EXTERNAL_LINK_UPDATED: projectTaskExternalLinkEventPayloadSchema,
  PROJECT_TASK_EXTERNAL_LINK_REMOVED: projectTaskExternalLinkEventPayloadSchema,
  PROJECT_TASK_COMPLETED: projectTaskCompletedEventPayloadSchema,
  PROJECT_TASK_DEPENDENCY_BLOCKED: projectTaskDependencyBlockedEventPayloadSchema,
  PROJECT_TASK_DEPENDENCY_UNBLOCKED: projectTaskDependencyUnblockedEventPayloadSchema,
  PROJECT_APPROVAL_REQUESTED: projectApprovalRequestedEventPayloadSchema,
  PROJECT_APPROVAL_GRANTED: projectApprovalGrantedEventPayloadSchema,
  PROJECT_APPROVAL_REJECTED: projectApprovalRejectedEventPayloadSchema,
  PROJECT_MILESTONE_READY: ProjectMilestoneReadyPayloadSchema,
  PROJECT_BUDGET_THRESHOLD_REACHED: ProjectBudgetThresholdReachedPayloadSchema,
  PROJECT_BUDGET_EXCEEDED: ProjectBudgetExceededPayloadSchema,
  PROJECT_BILLING_CONFIG_CREATED: ProjectBillingConfigEventPayloadSchema,
  PROJECT_BILLING_CONFIG_UPDATED: ProjectBillingConfigEventPayloadSchema,
  PROJECT_BILLING_CONFIG_DELETED: ProjectBillingConfigEventPayloadSchema,
  PROJECT_BILLING_SCHEDULE_ENTRY_CREATED: ProjectBillingScheduleEventPayloadSchema,
  PROJECT_BILLING_SCHEDULE_ENTRY_UPDATED: ProjectBillingScheduleEventPayloadSchema,
  PROJECT_BILLING_SCHEDULE_STATUS_CHANGED: ProjectBillingScheduleEventPayloadSchema,
  PROJECT_BILLING_SCHEDULE_ENTRY_DELETED: ProjectBillingScheduleEventPayloadSchema,
  PROJECT_BILLING_PAYMENT_STATUS_CHANGED: ProjectBillingPaymentStatusEventPayloadSchema,

  // Time entries (legacy)
  TIME_ENTRY_CREATED: TimeEntryEventPayloadSchema,
  TIME_ENTRY_UPDATED: TimeEntryEventPayloadSchema,
  TIME_ENTRY_DELETED: TimeEntryEventPayloadSchema,
  TIME_ENTRY_SUBMITTED: TimeEntryEventPayloadSchema,
  TIME_ENTRY_APPROVED: TimeEntryEventPayloadSchema,
  TIME_ENTRY_CHANGES_REQUESTED: TimeEntryEventPayloadSchema,

  // Billing (existing + legacy)
  INVOICE_CREATED: InvoiceSearchEventPayloadSchema,
  INVOICE_UPDATED: InvoiceSearchEventPayloadSchema,
  INVOICE_DELETED: InvoiceSearchEventPayloadSchema,
  INVOICE_GENERATED: InvoiceGeneratedPayloadSchema,
  INVOICE_FINALIZED: InvoiceFinalizedPayloadSchema,
  INVOICE_ITEM_CREATED: InvoiceItemEventPayloadSchema,
  INVOICE_ITEM_UPDATED: InvoiceItemEventPayloadSchema,
  INVOICE_ITEM_DELETED: InvoiceItemEventPayloadSchema,
  INVOICE_ANNOTATION_CREATED: InvoiceAnnotationEventPayloadSchema,
  INVOICE_ANNOTATION_UPDATED: InvoiceAnnotationEventPayloadSchema,
  INVOICE_ANNOTATION_DELETED: InvoiceAnnotationEventPayloadSchema,

  // Billing (domain expansion)
  INVOICE_SENT: invoiceSentEventPayloadSchema,
  INVOICE_STATUS_CHANGED: invoiceStatusChangedEventPayloadSchema,
  INVOICE_DUE_DATE_CHANGED: invoiceDueDateChangedEventPayloadSchema,
  INVOICE_OVERDUE: invoiceOverdueEventPayloadSchema,
  INVOICE_WRITTEN_OFF: invoiceWrittenOffEventPayloadSchema,
  INVOICE_NUMBER_ASSIGNED: invoiceNumberAssignedEventPayloadSchema,
  PAYMENT_RECORDED: paymentRecordedEventPayloadSchema,
  PAYMENT_APPLIED: paymentAppliedEventPayloadSchema,
  PAYMENT_FAILED: paymentFailedEventPayloadSchema,
  PAYMENT_REFUNDED: paymentRefundedEventPayloadSchema,
  PAYMENT_REVERSED: paymentReversedEventPayloadSchema,
  CREDIT_NOTE_CREATED: creditNoteCreatedEventPayloadSchema,
  CREDIT_NOTE_APPLIED: creditNoteAppliedEventPayloadSchema,
  CREDIT_NOTE_VOIDED: creditNoteVoidedEventPayloadSchema,
  CREDIT_EXPIRING: creditExpiringEventPayloadSchema,
  PREPAID_BALANCE_ALERT_SCAN_REQUESTED: prepaidBalanceAlertScanRequestedEventPayloadSchema,
  PREPAID_BLOCK_USAGE_CHANGED: prepaidBlockUsageChangedEventPayloadSchema,
  HOUR_BLOCK_EXPIRING: hourBlockExpiringEventPayloadSchema,
  CONTRACT_CREATED: ContractCreatedPayloadSchema,
  CONTRACT_UPDATED: ContractUpdatedPayloadSchema,
  CONTRACT_DELETED: ContractSearchEventPayloadSchema,
  CONTRACT_STATUS_CHANGED: ContractStatusChangedPayloadSchema,
  CONTRACT_RENEWAL_UPCOMING: contractRenewalUpcomingEventPayloadSchema,
  CLIENT_CONTRACT_CREATED: ClientContractEventPayloadSchema,
  CLIENT_CONTRACT_UPDATED: ClientContractEventPayloadSchema,
  CLIENT_CONTRACT_DELETED: ClientContractEventPayloadSchema,
  RECURRING_BILLING_RUN_STARTED: recurringBillingRunStartedEventPayloadSchema,
  RECURRING_BILLING_RUN_COMPLETED: recurringBillingRunCompletedEventPayloadSchema,
  RECURRING_BILLING_RUN_FAILED: recurringBillingRunFailedEventPayloadSchema,

  // CRM (domain expansion)
  CLIENT_ANNIVERSARY_UPCOMING: clientAnniversaryUpcomingEventPayloadSchema,
  CLIENT_CREATED: clientCreatedEventPayloadSchema,
  CLIENT_UPDATED: clientUpdatedEventPayloadSchema,
  CLIENT_STATUS_CHANGED: clientStatusChangedEventPayloadSchema,
  CLIENT_OWNER_ASSIGNED: clientOwnerAssignedEventPayloadSchema,
  CLIENT_MERGED: clientMergedEventPayloadSchema,
  CLIENT_ARCHIVED: clientArchivedEventPayloadSchema,
  CLIENT_DELETED: clientDeletedEventPayloadSchema,
  QUOTE_SENT: quoteSentEventPayloadSchema,
  QUOTE_VIEWED: quoteViewedEventPayloadSchema,
  QUOTE_APPROVED: quoteApprovedEventPayloadSchema,
  QUOTE_ACCEPTED: quoteAcceptedEventPayloadSchema,
  QUOTE_REJECTED: quoteRejectedEventPayloadSchema,
  QUOTE_EXPIRED: quoteExpiredEventPayloadSchema,
  QUOTE_CONVERTED: quoteConvertedEventPayloadSchema,
  QUOTE_CONVERSION_REVERTED: quoteConversionRevertedEventPayloadSchema,
  QUOTE_SUPERSEDED: quoteSupersededEventPayloadSchema,
  QUOTE_CANCELLED: quoteCancelledEventPayloadSchema,
  CLIENT_LOCATION_CREATED: clientLocationCreatedEventPayloadSchema,
  CLIENT_LOCATION_UPDATED: clientLocationUpdatedEventPayloadSchema,
  CLIENT_LOCATION_DEACTIVATED: clientLocationDeactivatedEventPayloadSchema,
  CLIENT_LOCATION_DELETED: clientLocationDeletedEventPayloadSchema,
  CONTACT_CREATED: contactCreatedEventPayloadSchema,
  CONTACT_UPDATED: contactUpdatedEventPayloadSchema,
  CONTACT_PRIMARY_SET: contactPrimarySetEventPayloadSchema,
  CONTACT_ARCHIVED: contactArchivedEventPayloadSchema,
  CONTACT_DELETED: contactDeletedEventPayloadSchema,
  CONTACT_MERGED: contactMergedEventPayloadSchema,
  INTERACTION_LOGGED: interactionLoggedEventPayloadSchema,
  INTERACTION_CREATED: InteractionEventPayloadSchema,
  INTERACTION_UPDATED: InteractionEventPayloadSchema,
  INTERACTION_DELETED: InteractionEventPayloadSchema,
  NOTE_CREATED: noteCreatedEventPayloadSchema,
  TAG_DEFINITION_CREATED: tagDefinitionCreatedEventPayloadSchema,
  TAG_DEFINITION_UPDATED: tagDefinitionUpdatedEventPayloadSchema,
  TAG_DEFINITION_DELETED: TagDefinitionDeletedPayloadSchema,
  TAG_APPLIED: tagAppliedEventPayloadSchema,
  TAG_REMOVED: tagRemovedEventPayloadSchema,
  BOARD_CREATED: BoardEventPayloadSchema,
  BOARD_UPDATED: BoardEventPayloadSchema,
  BOARD_DELETED: BoardEventPayloadSchema,
  CATEGORY_CREATED: CategoryEventPayloadSchema,
  CATEGORY_UPDATED: CategoryEventPayloadSchema,
  CATEGORY_DELETED: CategoryEventPayloadSchema,
  STATUS_CREATED: StatusEventPayloadSchema,
  STATUS_UPDATED: StatusEventPayloadSchema,
  STATUS_DELETED: StatusEventPayloadSchema,

  // Opportunities
  OPPORTUNITY_CREATED: opportunityCreatedEventPayloadSchema,
  OPPORTUNITY_STAGE_CHANGED: opportunityStageChangedEventPayloadSchema,
  OPPORTUNITY_STATUS_CHANGED: opportunityStatusChangedEventPayloadSchema,
  OPPORTUNITY_STALLED: opportunityStalledEventPayloadSchema,
  OPPORTUNITY_ESCALATED: opportunityEscalatedEventPayloadSchema,
  OPPORTUNITY_NEXT_ACTION_OVERDUE: opportunityNextActionOverdueEventPayloadSchema,
  OPPORTUNITY_SUGGESTION_CREATED: opportunitySuggestionCreatedEventPayloadSchema,

  // Users
  USER_CREATED: UserEventPayloadSchema,
  USER_UPDATED: UserEventPayloadSchema,
  USER_DELETED: UserEventPayloadSchema,
  USER_ROLES_UPDATED: UserEventPayloadSchema,

  // Documents (domain expansion)
  DOCUMENT_UPLOADED: documentUploadedEventPayloadSchema,
  DOCUMENT_UPDATED: documentUpdatedEventPayloadSchema,
  DOCUMENT_DELETED: documentDeletedEventPayloadSchema,
  DOCUMENT_ASSOCIATED: documentAssociatedEventPayloadSchema,
  DOCUMENT_DETACHED: documentDetachedEventPayloadSchema,
  DOCUMENT_GENERATED: documentGeneratedEventPayloadSchema,
  DOCUMENT_SIGNATURE_REQUESTED: documentSignatureRequestedEventPayloadSchema,
  DOCUMENT_SIGNED: documentSignedEventPayloadSchema,
  DOCUMENT_SIGNATURE_EXPIRED: documentSignatureExpiredEventPayloadSchema,
  KB_ARTICLE_CREATED: kbArticleEventPayloadSchema,
  KB_ARTICLE_UPDATED: kbArticleEventPayloadSchema,
  KB_ARTICLE_DELETED: kbArticleEventPayloadSchema,
  SERVICE_CATALOG_CREATED: ServiceCatalogEventPayloadSchema,
  SERVICE_CATALOG_UPDATED: ServiceCatalogEventPayloadSchema,
  SERVICE_CATALOG_DELETED: ServiceCatalogEventPayloadSchema,
  SERVICE_REQUEST_SUBMISSION_CREATED: ServiceRequestSubmissionEventPayloadSchema,
  SERVICE_REQUEST_SUBMISSION_UPDATED: ServiceRequestSubmissionEventPayloadSchema,
  SERVICE_REQUEST_SUBMISSION_DELETED: ServiceRequestSubmissionEventPayloadSchema,
  SERVICE_REQUEST_SUBMITTED: serviceRequestSubmittedEventPayloadSchema,
  SERVICE_REQUEST_DEFINITION_CREATED: ServiceRequestDefinitionEventPayloadSchema,
  SERVICE_REQUEST_DEFINITION_UPDATED: ServiceRequestDefinitionEventPayloadSchema,
  SERVICE_REQUEST_DEFINITION_DELETED: ServiceRequestDefinitionEventPayloadSchema,
  WORKFLOW_TASK_CREATED: WorkflowTaskEventPayloadSchema,
  WORKFLOW_TASK_UPDATED: WorkflowTaskEventPayloadSchema,
  WORKFLOW_TASK_DELETED: WorkflowTaskEventPayloadSchema,
  WORKFLOW_TASK_ASSIGNMENT_CHANGED: WorkflowTaskEventPayloadSchema,

  // Email providers + inbound email (already present)
  INBOUND_EMAIL_RECEIVED: InboundEmailReceivedPayloadSchema,
  EMAIL_PROVIDER_CONNECTED: emailProviderConnectedEventPayloadSchema,
  EMAIL_PROVIDER_DISCONNECTED: emailProviderDisconnectedEventPayloadSchema,

  // Email (domain expansion)
  INBOUND_EMAIL_REPLY_RECEIVED: inboundEmailReplyReceivedEventPayloadSchema,
  OUTBOUND_EMAIL_QUEUED: outboundEmailQueuedEventPayloadSchema,
  OUTBOUND_EMAIL_SENT: outboundEmailSentEventPayloadSchema,
  OUTBOUND_EMAIL_FAILED: outboundEmailFailedEventPayloadSchema,
  EMAIL_DELIVERED: emailDeliveredEventPayloadSchema,
  EMAIL_BOUNCED: emailBouncedEventPayloadSchema,
  EMAIL_COMPLAINT_RECEIVED: emailComplaintReceivedEventPayloadSchema,
  EMAIL_UNSUBSCRIBED: emailUnsubscribedEventPayloadSchema,

  // Notifications (domain expansion)
  NOTIFICATION_SENT: notificationSentEventPayloadSchema,
  NOTIFICATION_DELIVERED: notificationDeliveredEventPayloadSchema,
  NOTIFICATION_FAILED: notificationFailedEventPayloadSchema,
  NOTIFICATION_READ: notificationReadEventPayloadSchema,
  WORKFLOW_IN_APP_NOTIFICATION_CREATED: workflowInAppNotificationCreatedEventPayloadSchema,

  // Surveys/CSAT (legacy + domain expansion)
  SURVEY_INVITATION_SENT: SurveyInvitationSentPayloadSchema,
  SURVEY_RESPONSE_SUBMITTED: SurveyResponseSubmittedPayloadSchema,
  SURVEY_NEGATIVE_RESPONSE: SurveyNegativeResponsePayloadSchema,
  SURVEY_SENT: surveySentEventPayloadSchema,
  SURVEY_RESPONSE_RECEIVED: surveyResponseReceivedEventPayloadSchema,
  SURVEY_REMINDER_SENT: surveyReminderSentEventPayloadSchema,
  SURVEY_EXPIRED: surveyExpiredEventPayloadSchema,
  CSAT_ALERT_TRIGGERED: csatAlertTriggeredEventPayloadSchema,

  // Integrations (existing)
  CUSTOM_EVENT: CustomEventPayloadSchema,
  ACCOUNTING_EXPORT_COMPLETED: AccountingExportEventPayloadSchema,
  ACCOUNTING_EXPORT_FAILED: AccountingExportEventPayloadSchema,
  CALENDAR_SYNC_STARTED: CalendarSyncEventPayloadSchema,
  CALENDAR_SYNC_COMPLETED: CalendarSyncEventPayloadSchema,
  CALENDAR_SYNC_FAILED: CalendarSyncEventPayloadSchema,
  CALENDAR_CONFLICT_DETECTED: CalendarConflictEventPayloadSchema,

  // Integrations (domain expansion)
  INTEGRATION_SYNC_STARTED: integrationSyncStartedEventPayloadSchema,
  INTEGRATION_SYNC_COMPLETED: integrationSyncCompletedEventPayloadSchema,
  INTEGRATION_SYNC_FAILED: integrationSyncFailedEventPayloadSchema,
  INTEGRATION_WEBHOOK_RECEIVED: integrationWebhookReceivedEventPayloadSchema,
  INTEGRATION_CONNECTED: integrationConnectedEventPayloadSchema,
  INTEGRATION_DISCONNECTED: integrationDisconnectedEventPayloadSchema,
  INTEGRATION_TOKEN_EXPIRING: integrationTokenExpiringEventPayloadSchema,
  INTEGRATION_TOKEN_REFRESH_FAILED: integrationTokenRefreshFailedEventPayloadSchema,
  EXTERNAL_MAPPING_CHANGED: externalMappingChangedEventPayloadSchema,
  MARKETPLACE_ISSUE_OPENED: marketplaceIssueOpenedEventPayloadSchema,
  MARKETPLACE_RENEWAL_WINDOW_DUE: marketplaceRenewalWindowDueEventPayloadSchema,

  // Messaging + mentions (legacy)
  MESSAGE_SENT: MessageSentPayloadSchema,
  USER_MENTIONED_IN_DOCUMENT: DocumentMentionPayloadSchema,

  // Assets + media (domain expansion)
  ASSET_CREATED: assetCreatedEventPayloadSchema,
  ASSET_UPDATED: assetUpdatedEventPayloadSchema,
  ASSET_DELETED: AssetDeletedPayloadSchema,
  ASSET_ASSIGNED: assetAssignedEventPayloadSchema,
  ASSET_UNASSIGNED: assetUnassignedEventPayloadSchema,
  ASSET_WARRANTY_EXPIRING: assetWarrantyExpiringEventPayloadSchema,
  ASSET_CUSTODY_CHANGED: assetCustodyChangedEventPayloadSchema,
  ASSET_CHECKED_OUT: assetCheckedOutEventPayloadSchema,
  ASSET_CHECKED_IN: assetCheckedInEventPayloadSchema,
  CHECKOUT_REQUESTED: checkoutRequestedEventPayloadSchema,
  CHECKOUT_APPROVED: checkoutApprovedEventPayloadSchema,
  CHECKOUT_REJECTED: checkoutRejectedEventPayloadSchema,
  CHECKOUT_CHECKIN_REQUESTED: checkoutCheckinRequestedEventPayloadSchema,
  CHECKOUT_ACCEPTED: checkoutAcceptedEventPayloadSchema,
  CHECKOUT_DECLINED: checkoutDeclinedEventPayloadSchema,
  ASSET_CHECKIN_DUE: assetCheckinDueEventPayloadSchema,
  FILE_UPLOADED: fileUploadedEventPayloadSchema,
  MEDIA_PROCESSING_SUCCEEDED: mediaProcessingSucceededEventPayloadSchema,
  MEDIA_PROCESSING_FAILED: mediaProcessingFailedEventPayloadSchema,

  // RMM Integration Events
  RMM_DEVICE_CREATED: RmmDeviceEventPayloadSchema,
  RMM_DEVICE_UPDATED: RmmDeviceEventPayloadSchema,
  RMM_DEVICE_DELETED: RmmDeviceEventPayloadSchema,
  RMM_DEVICE_ONLINE: RmmDeviceStatusEventPayloadSchema,
  RMM_DEVICE_OFFLINE: RmmDeviceStatusEventPayloadSchema,
  RMM_ALERT_TRIGGERED: RmmAlertEventPayloadSchema,
  RMM_ALERT_RESOLVED: RmmAlertEventPayloadSchema,
  RMM_SYNC_STARTED: RmmSyncEventPayloadSchema,
  RMM_SYNC_COMPLETED: RmmSyncEventPayloadSchema,
  RMM_SYNC_FAILED: RmmSyncEventPayloadSchema,
  RMM_WEBHOOK_RECEIVED: RmmWebhookEventPayloadSchema,

  // Inventory
  INVENTORY_STOCK_LOW: inventoryStockLowEventPayloadSchema,
  INVENTORY_PO_RECEIVED: inventoryPoReceivedEventPayloadSchema,
  INVENTORY_SO_FULFILLED: inventorySoFulfilledEventPayloadSchema,
  INVENTORY_RMA_CREATED: inventoryRmaCreatedEventPayloadSchema,
  INVENTORY_RMA_UPDATED: inventoryRmaUpdatedEventPayloadSchema,
  INVENTORY_SALES_ORDER_CREATED: inventorySalesOrderCreatedEventPayloadSchema,
  INVENTORY_SALES_ORDER_UPDATED: inventorySalesOrderUpdatedEventPayloadSchema,
  INVENTORY_SALES_ORDER_DELETED: inventorySalesOrderDeletedEventPayloadSchema,
  INVENTORY_PURCHASE_ORDER_CREATED: inventoryPurchaseOrderCreatedEventPayloadSchema,
  INVENTORY_PURCHASE_ORDER_UPDATED: inventoryPurchaseOrderUpdatedEventPayloadSchema,
  INVENTORY_PURCHASE_ORDER_DELETED: inventoryPurchaseOrderDeletedEventPayloadSchema,
  INVENTORY_STOCK_UNIT_CREATED: inventoryStockUnitSearchEventPayloadSchema,
  INVENTORY_STOCK_UNIT_UPDATED: inventoryStockUnitSearchEventPayloadSchema,
  INVENTORY_STOCK_UNIT_DELETED: inventoryStockUnitSearchEventPayloadSchema,
  INVENTORY_TRANSFER_DISPATCHED: inventoryTransferDispatchedEventPayloadSchema,
  INVENTORY_TRANSFER_RECEIVED: inventoryTransferReceivedEventPayloadSchema,
  INVENTORY_COUNT_SUBMITTED: inventoryCountSubmittedEventPayloadSchema,
  INVENTORY_COUNT_APPROVED: inventoryCountApprovedEventPayloadSchema,

  // Generic unknown type for custom events
  UNKNOWN: CustomEventPayloadSchema,
} as const;

export const EventPayloadSchemas = { ...CorePayloadSchemas, ...EXTENSION_PAYLOAD_SCHEMAS } as const;

const missingPayloadSchemas = EVENT_TYPES.filter((t) => !(t in EventPayloadSchemas));
if (missingPayloadSchemas.length > 0) {
  throw new Error(
    `[eventBusSchema] Missing payload schemas for event types: ${missingPayloadSchemas.join(', ')}`
  );
}

// Create specific event schemas by extending base schema with payload
export const EventSchemas = Object.entries(EventPayloadSchemas).reduce(
  (schemas, [eventType, payloadSchema]) => ({
    ...schemas,
    [eventType]: BaseEventSchema.superRefine((event, context) => {
      const issue = collaborationActorPayloadIssue(event.payload);
      if (issue) context.addIssue({ code: z.ZodIssueCode.custom, path: ['payload', 'actorReference'], message: issue });
    }).pipe(BaseEventSchema.extend({
      eventType: z.literal(eventType as EventType),
      payload: payloadSchema,
    })),
  }),
  {} as Record<EventType, z.ZodType<any, any>>
);

// TypeScript types
export type BaseEvent = z.infer<typeof BaseEventSchema>;
export type TicketCreatedEvent = z.infer<typeof EventSchemas.TICKET_CREATED>;
export type TicketUpdatedEvent = z.infer<typeof EventSchemas.TICKET_UPDATED>;
export type TicketClosedEvent = z.infer<typeof EventSchemas.TICKET_CLOSED>;
export type TicketAutoCloseWarningEvent = z.infer<typeof EventSchemas.TICKET_AUTO_CLOSE_WARNING>;
export type MaintenanceJobRequestedEvent = z.infer<typeof EventSchemas.MAINTENANCE_JOB_REQUESTED>;
export type TicketDeletedEvent = z.infer<typeof EventSchemas.TICKET_DELETED>;
export type TicketAssignedEvent = z.infer<typeof EventSchemas.TICKET_ASSIGNED>;
export type TicketAdditionalAgentAssignedEvent = z.infer<typeof EventSchemas.TICKET_ADDITIONAL_AGENT_ASSIGNED>;
export type TicketCommentAddedEvent = z.infer<typeof EventSchemas.TICKET_COMMENT_ADDED>;
export type TicketCommentUpdatedEvent = z.infer<typeof EventSchemas.TICKET_COMMENT_UPDATED>;
export type TicketCommentDeletedEvent = z.infer<typeof EventSchemas.TICKET_COMMENT_DELETED>;
export type TicketResponseStateChangedEvent = z.infer<typeof EventSchemas.TICKET_RESPONSE_STATE_CHANGED>;
export type ProjectCreatedEvent = z.infer<typeof EventSchemas.PROJECT_CREATED>;
export type ProjectUpdatedEvent = z.infer<typeof EventSchemas.PROJECT_UPDATED>;
export type ProjectClosedEvent = z.infer<typeof EventSchemas.PROJECT_CLOSED>;
export type ProjectAssignedEvent = z.infer<typeof EventSchemas.PROJECT_ASSIGNED>;
export type ProjectTaskAssignedEvent = z.infer<typeof EventSchemas.PROJECT_TASK_ASSIGNED>;
export type ProjectTaskAdditionalAgentAssignedEvent = z.infer<typeof EventSchemas.PROJECT_TASK_ADDITIONAL_AGENT_ASSIGNED>;
export type ProjectTaskUpdatedEvent = z.infer<typeof EventSchemas.PROJECT_TASK_UPDATED>;
export type ProjectMilestoneReadyEvent = z.infer<typeof EventSchemas.PROJECT_MILESTONE_READY>;
export type ProjectBudgetThresholdReachedEvent = z.infer<typeof EventSchemas.PROJECT_BUDGET_THRESHOLD_REACHED>;
export type ProjectBudgetExceededEvent = z.infer<typeof EventSchemas.PROJECT_BUDGET_EXCEEDED>;
export type ProjectBillingConfigCreatedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_CONFIG_CREATED>;
export type ProjectBillingConfigUpdatedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_CONFIG_UPDATED>;
export type ProjectBillingConfigDeletedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_CONFIG_DELETED>;
export type ProjectBillingScheduleEntryCreatedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_SCHEDULE_ENTRY_CREATED>;
export type ProjectBillingScheduleEntryUpdatedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_SCHEDULE_ENTRY_UPDATED>;
export type ProjectBillingScheduleStatusChangedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_SCHEDULE_STATUS_CHANGED>;
export type ProjectBillingScheduleEntryDeletedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_SCHEDULE_ENTRY_DELETED>;
export type ProjectBillingPaymentStatusChangedEvent = z.infer<typeof EventSchemas.PROJECT_BILLING_PAYMENT_STATUS_CHANGED>;
export type TaskCommentAddedEvent = z.infer<typeof EventSchemas.TASK_COMMENT_ADDED>;
export type TaskCommentUpdatedEvent = z.infer<typeof EventSchemas.TASK_COMMENT_UPDATED>;
export type TimeEntrySubmittedEvent = z.infer<typeof EventSchemas.TIME_ENTRY_SUBMITTED>;
export type TimeEntryApprovedEvent = z.infer<typeof EventSchemas.TIME_ENTRY_APPROVED>;
export type TimeEntryCreatedEvent = z.infer<typeof EventSchemas.TIME_ENTRY_CREATED>;
export type TimeEntryUpdatedEvent = z.infer<typeof EventSchemas.TIME_ENTRY_UPDATED>;
export type TimeEntryDeletedEvent = z.infer<typeof EventSchemas.TIME_ENTRY_DELETED>;
export type TimeEntryChangesRequestedEvent = z.infer<typeof EventSchemas.TIME_ENTRY_CHANGES_REQUESTED>;
export type TagDefinitionDeletedEvent = z.infer<typeof EventSchemas.TAG_DEFINITION_DELETED>;
export type InvoiceGeneratedEvent = z.infer<typeof EventSchemas.INVOICE_GENERATED>;
export type InvoiceFinalizedEvent = z.infer<typeof EventSchemas.INVOICE_FINALIZED>;
export type CreditExpiringEvent = z.infer<typeof EventSchemas.CREDIT_EXPIRING>;
export type PrepaidBalanceAlertScanRequestedEvent = z.infer<typeof EventSchemas.PREPAID_BALANCE_ALERT_SCAN_REQUESTED>;
export type PrepaidBlockUsageChangedEvent = z.infer<typeof EventSchemas.PREPAID_BLOCK_USAGE_CHANGED>;
export type HourBlockExpiringEvent = z.infer<typeof EventSchemas.HOUR_BLOCK_EXPIRING>;
export type CustomEvent = z.infer<typeof EventSchemas.CUSTOM_EVENT>;
export type InboundEmailReceivedEvent = z.infer<typeof EventSchemas.INBOUND_EMAIL_RECEIVED>;
export type AccountingExportCompletedEvent = z.infer<typeof EventSchemas.ACCOUNTING_EXPORT_COMPLETED>;
export type AccountingExportFailedEvent = z.infer<typeof EventSchemas.ACCOUNTING_EXPORT_FAILED>;
export type ScheduleEntryCreatedEvent = z.infer<typeof EventSchemas.SCHEDULE_ENTRY_CREATED>;
export type ScheduleEntryUpdatedEvent = z.infer<typeof EventSchemas.SCHEDULE_ENTRY_UPDATED>;
export type ScheduleEntryDeletedEvent = z.infer<typeof EventSchemas.SCHEDULE_ENTRY_DELETED>;
export type CalendarShareGrantedEvent = z.infer<typeof EventSchemas.CALENDAR_SHARE_GRANTED>;
export type BoardCreatedEvent = z.infer<typeof EventSchemas.BOARD_CREATED>;
export type BoardUpdatedEvent = z.infer<typeof EventSchemas.BOARD_UPDATED>;
export type BoardDeletedEvent = z.infer<typeof EventSchemas.BOARD_DELETED>;
export type CategoryCreatedEvent = z.infer<typeof EventSchemas.CATEGORY_CREATED>;
export type CategoryUpdatedEvent = z.infer<typeof EventSchemas.CATEGORY_UPDATED>;
export type CategoryDeletedEvent = z.infer<typeof EventSchemas.CATEGORY_DELETED>;
export type StatusCreatedEvent = z.infer<typeof EventSchemas.STATUS_CREATED>;
export type StatusUpdatedEvent = z.infer<typeof EventSchemas.STATUS_UPDATED>;
export type StatusDeletedEvent = z.infer<typeof EventSchemas.STATUS_DELETED>;
export type CalendarSyncStartedEvent = z.infer<typeof EventSchemas.CALENDAR_SYNC_STARTED>;
export type CalendarSyncCompletedEvent = z.infer<typeof EventSchemas.CALENDAR_SYNC_COMPLETED>;
export type CalendarSyncFailedEvent = z.infer<typeof EventSchemas.CALENDAR_SYNC_FAILED>;
export type CalendarConflictDetectedEvent = z.infer<typeof EventSchemas.CALENDAR_CONFLICT_DETECTED>;
export type SurveyInvitationSentEvent = z.infer<typeof EventSchemas.SURVEY_INVITATION_SENT>;
export type SurveyResponseSubmittedEvent = z.infer<typeof EventSchemas.SURVEY_RESPONSE_SUBMITTED>;
export type SurveyNegativeResponseEvent = z.infer<typeof EventSchemas.SURVEY_NEGATIVE_RESPONSE>;
export type MessageSentEvent = z.infer<typeof EventSchemas.MESSAGE_SENT>;
export type UserMentionedInDocumentEvent = z.infer<typeof EventSchemas.USER_MENTIONED_IN_DOCUMENT>;
export type AppointmentRequestCreatedEvent = z.infer<typeof EventSchemas.APPOINTMENT_REQUEST_CREATED>;
export type AppointmentRequestApprovedEvent = z.infer<typeof EventSchemas.APPOINTMENT_REQUEST_APPROVED>;
export type AppointmentRequestDeclinedEvent = z.infer<typeof EventSchemas.APPOINTMENT_REQUEST_DECLINED>;
export type AppointmentRequestCancelledEvent = z.infer<typeof EventSchemas.APPOINTMENT_REQUEST_CANCELLED>;
// RMM Integration Event Types
export type RmmDeviceCreatedEvent = z.infer<typeof EventSchemas.RMM_DEVICE_CREATED>;
export type RmmDeviceUpdatedEvent = z.infer<typeof EventSchemas.RMM_DEVICE_UPDATED>;
export type RmmDeviceDeletedEvent = z.infer<typeof EventSchemas.RMM_DEVICE_DELETED>;
export type RmmDeviceOnlineEvent = z.infer<typeof EventSchemas.RMM_DEVICE_ONLINE>;
export type RmmDeviceOfflineEvent = z.infer<typeof EventSchemas.RMM_DEVICE_OFFLINE>;
export type RmmAlertTriggeredEvent = z.infer<typeof EventSchemas.RMM_ALERT_TRIGGERED>;
export type RmmAlertResolvedEvent = z.infer<typeof EventSchemas.RMM_ALERT_RESOLVED>;
export type RmmSyncStartedEvent = z.infer<typeof EventSchemas.RMM_SYNC_STARTED>;
export type RmmSyncCompletedEvent = z.infer<typeof EventSchemas.RMM_SYNC_COMPLETED>;
export type RmmSyncFailedEvent = z.infer<typeof EventSchemas.RMM_SYNC_FAILED>;
export type RmmWebhookReceivedEvent = z.infer<typeof EventSchemas.RMM_WEBHOOK_RECEIVED>;
export type InventoryStockLowEvent = z.infer<typeof EventSchemas.INVENTORY_STOCK_LOW>;
export type InventoryPoReceivedEvent = z.infer<typeof EventSchemas.INVENTORY_PO_RECEIVED>;
export type InventorySoFulfilledEvent = z.infer<typeof EventSchemas.INVENTORY_SO_FULFILLED>;
export type InventoryRmaCreatedEvent = z.infer<typeof EventSchemas.INVENTORY_RMA_CREATED>;
export type InventoryRmaUpdatedEvent = z.infer<typeof EventSchemas.INVENTORY_RMA_UPDATED>;
export type InventorySalesOrderCreatedEvent = z.infer<typeof EventSchemas.INVENTORY_SALES_ORDER_CREATED>;
export type InventorySalesOrderUpdatedEvent = z.infer<typeof EventSchemas.INVENTORY_SALES_ORDER_UPDATED>;
export type InventorySalesOrderDeletedEvent = z.infer<typeof EventSchemas.INVENTORY_SALES_ORDER_DELETED>;
export type InventoryPurchaseOrderCreatedEvent = z.infer<typeof EventSchemas.INVENTORY_PURCHASE_ORDER_CREATED>;
export type InventoryPurchaseOrderUpdatedEvent = z.infer<typeof EventSchemas.INVENTORY_PURCHASE_ORDER_UPDATED>;
export type InventoryPurchaseOrderDeletedEvent = z.infer<typeof EventSchemas.INVENTORY_PURCHASE_ORDER_DELETED>;
export type InventoryStockUnitCreatedEvent = z.infer<typeof EventSchemas.INVENTORY_STOCK_UNIT_CREATED>;
export type InventoryStockUnitUpdatedEvent = z.infer<typeof EventSchemas.INVENTORY_STOCK_UNIT_UPDATED>;
export type InventoryStockUnitDeletedEvent = z.infer<typeof EventSchemas.INVENTORY_STOCK_UNIT_DELETED>;
export type InventoryTransferDispatchedEvent = z.infer<typeof EventSchemas.INVENTORY_TRANSFER_DISPATCHED>;
export type InventoryTransferReceivedEvent = z.infer<typeof EventSchemas.INVENTORY_TRANSFER_RECEIVED>;
export type InventoryCountSubmittedEvent = z.infer<typeof EventSchemas.INVENTORY_COUNT_SUBMITTED>;
export type InventoryCountApprovedEvent = z.infer<typeof EventSchemas.INVENTORY_COUNT_APPROVED>;
export type ServiceRequestSubmittedEvent = z.infer<typeof EventSchemas.SERVICE_REQUEST_SUBMITTED>;
export type AssetCheckedOutEvent = z.infer<typeof EventSchemas.ASSET_CHECKED_OUT>;
export type AssetCheckedInEvent = z.infer<typeof EventSchemas.ASSET_CHECKED_IN>;
export type CheckoutRequestedEvent = z.infer<typeof EventSchemas.CHECKOUT_REQUESTED>;
export type CheckoutApprovedEvent = z.infer<typeof EventSchemas.CHECKOUT_APPROVED>;
export type CheckoutRejectedEvent = z.infer<typeof EventSchemas.CHECKOUT_REJECTED>;
export type CheckoutCheckinRequestedEvent = z.infer<typeof EventSchemas.CHECKOUT_CHECKIN_REQUESTED>;
export type CheckoutAcceptedEvent = z.infer<typeof EventSchemas.CHECKOUT_ACCEPTED>;
export type CheckoutDeclinedEvent = z.infer<typeof EventSchemas.CHECKOUT_DECLINED>;
export type AssetCheckinDueEvent = z.infer<typeof EventSchemas.ASSET_CHECKIN_DUE>;
export type MarketplaceIssueOpenedEvent = z.infer<typeof EventSchemas.MARKETPLACE_ISSUE_OPENED>;
export type MarketplaceRenewalWindowDueEvent = z.infer<typeof EventSchemas.MARKETPLACE_RENEWAL_WINDOW_DUE>;

export type Event =
  {
    [K in keyof typeof EventSchemas]: z.infer<(typeof EventSchemas)[K]>;
  }[keyof typeof EventSchemas];

export type WorkflowPublishHooks = {
  executionId?: string;
  correlationKey?: string;
  eventName?: string;
  fromState?: string;
  toState?: string;
};

/**
 * Convert an event bus event to a workflow event
 * This ensures compatibility between the event bus and workflow systems
 */
export function convertToWorkflowEvent(event: Event, hooks?: WorkflowPublishHooks): any {
  // Workflow trigger payload schemas (BaseDomainEventPayloadSchema) require
  // `occurredAt`. Publishers that hand publishEvent a raw payload (inbound
  // email, legacy call sites) never stamp it, and the worker then skips every
  // matching workflow at payload validation. Default it at the stream boundary
  // so no publisher can silently opt out of workflow triggers (alga-2026-0002379).
  // LEVERAGE: friction workflow-payload-occurred-at — publishers should build payloads with
  // buildWorkflowPayload; this default is the backstop for the raw publishEvent callers. The workflow
  // worker repeats the default from the envelope timestamp at its consumer boundary
  // (WorkflowRuntimeV2EventStreamWorker.normalizeSourcePayload), so three layers now stamp one field.
  const rawPayload = event.payload as Record<string, unknown> | undefined;
  const payload =
    rawPayload && typeof rawPayload === 'object' && typeof rawPayload.occurredAt !== 'string'
      ? { ...rawPayload, occurredAt: event.timestamp }
      : event.payload;
  return {
    event_id: event.id,
    execution_id: hooks?.executionId,
    workflow_correlation_key: hooks?.correlationKey,
    event_name: hooks?.eventName ?? event.payload?.eventName ?? event.eventType,
    event_type: event.eventType,
    tenant: event.payload?.tenantId ?? event.payload?.tenant ?? '',
    timestamp: event.timestamp,
    from_state: hooks?.fromState,
    to_state: hooks?.toState,
    user_id: event.payload?.actorUserId ?? event.payload?.userId,
    payload
  };
}
