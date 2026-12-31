/**
 * Pure payload builders for catalogued ticket workflow events.
 *
 * Each builder returns the event-specific part of the payload. The envelope
 * (`tenantId`, `occurredAt`, `actorType`/`actorUserId`/`actorContactId`,
 * `idempotencyKey`) is added by `publishWorkflowEvent` via `buildWorkflowPayload`,
 * so callers pass those through `ctx`, never in the payload.
 *
 * The emitter contract test (server/src/test/unit/workflow-event-contracts) calls
 * these exact functions and validates the result with the schema the workflow
 * worker uses, so a builder that drifts from its registered schema fails CI.
 *
 * Optional inputs are only emitted when defined, so a builder never writes an
 * explicit `undefined` key that a consumer could mistake for a value.
 */

import type { CommentAuthorType, IEventPublisher, WorkflowActor } from '@alga-psa/types';
import { builtWorkflowPayload, resolveTicketEventActor, ticketEventActorFields, type TicketConversationMessageAddedEventPayload } from '@alga-psa/event-schemas';

export type TicketNotificationSuppression = {
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
};

/** Mirrors `TicketResponseState` in @alga-psa/types (shared cannot import it without a cycle). */
export type TicketResponseStateValue = 'awaiting_client' | 'awaiting_internal' | null;

export type TicketResponseStateTrigger = 'comment' | 'manual' | 'close';

/** Dot-path -> { previous, new } map, as the ticket workflow schemas expect. */
export type TicketChangeMap = Record<string, { old?: unknown; previous?: unknown; new?: unknown; [key: string]: unknown }>;

function withDefined<T extends Record<string, unknown>>(fields: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(fields) as Array<keyof T>) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  return out;
}

/**
 * actorType/actorUserId/actorContactId plus the legacy `userId` alias for a publisher call: the
 * explicit actor if given, else derived from `userId`. `userId` is only ever a real user id;
 * with no actor the payload says SYSTEM (never the ticket id).
 */
function publisherActorFields(data: { userId?: string; actor?: WorkflowActor }) {
  return ticketEventActorFields(data.actor ?? resolveTicketEventActor({ userId: data.userId }));
}

function suppressionFields(input: TicketNotificationSuppression): TicketNotificationSuppression {
  return withDefined({
    suppressContactNotifications: input.suppressContactNotifications,
    suppressInternalNotifications: input.suppressInternalNotifications,
  });
}

// ---------------------------------------------------------------------------
// TICKET_RESPONSE_STATE_CHANGED
// ---------------------------------------------------------------------------

/**
 * `previousResponseState` / `newResponseState` are the canonical fields the
 * schema defines. `previousState` / `newState` are kept as legacy aliases for
 * existing consumers. The schema marks the canonical fields optional, so the
 * contract test pins them with `expectFields` (alga0002101 renamed them once and
 * nothing failed).
 */
export function buildTicketResponseStateChangedPayload(input: {
  ticketId: string;
  userId: string | null;
  previousState: TicketResponseStateValue;
  newState: TicketResponseStateValue;
  trigger: TicketResponseStateTrigger;
}) {
  return builtWorkflowPayload('TICKET_RESPONSE_STATE_CHANGED', {
    ticketId: input.ticketId,
    userId: input.userId,
    previousResponseState: input.previousState,
    newResponseState: input.newState,
    previousState: input.previousState,
    newState: input.newState,
    trigger: input.trigger,
  });
}

// ---------------------------------------------------------------------------
// TICKET_CREATED
// ---------------------------------------------------------------------------

export type TicketCreatedExternalLink = {
  link_id?: string;
  entity_type: string;
  entity_id: string;
  system: string;
  external_id: string;
  external_parent_id?: string | null;
  realm?: string | null;
  url?: string | null;
  relationship: string;
};

/** REST API creation (TicketService.create / createFromAsset). */
/** `dueDate` / `ticketOrigin` for TICKET_CREATED; each key is only present when the caller supplied it. */
function ticketDueDateAndOriginFields(input: { dueDate?: Date | string | null; ticketOrigin?: string | null }) {
  return {
    ...(input.dueDate !== undefined
      ? { dueDate: input.dueDate ? new Date(input.dueDate).toISOString() : null }
      : {}),
    ...(input.ticketOrigin ? { ticketOrigin: input.ticketOrigin } : {}),
  };
}

export function buildApiTicketCreatedPayload(
  input: TicketNotificationSuppression & {
    ticketId: string;
    userId?: string;
    createdAt: string;
    boardId: string;
    priorityId?: string | null;
    clientId?: string | null;
    /** `tickets.due_date` as stored (Date or ISO string); null/absent when none. */
    dueDate?: Date | string | null;
    ticketOrigin?: string | null;
    externalLinks?: readonly TicketCreatedExternalLink[];
  }
) {
  return builtWorkflowPayload('TICKET_CREATED', {
    ticketId: input.ticketId,
    userId: input.userId,
    createdByUserId: input.userId,
    createdAt: input.createdAt,
    source: 'api',
    board_id: input.boardId,
    priority_id: input.priorityId,
    client_id: input.clientId,
    ...ticketDueDateAndOriginFields(input),
    ...(input.externalLinks && input.externalLinks.length > 0
      ? {
          externalLinks: input.externalLinks.map((link) => ({
            linkId: link.link_id,
            entityType: link.entity_type,
            entityId: link.entity_id,
            system: link.system,
            externalId: link.external_id,
            externalParentId: link.external_parent_id ?? null,
            realm: link.realm ?? null,
            url: link.url ?? null,
            relationship: link.relationship,
          })),
        }
      : {}),
    ...suppressionFields(input),
  });
}

/**
 * RMM alert ticket creation (shared/rmm/alerts/ticketCreatedEvent.ts). RMM inserts set neither column, so
 * the stored values are the column defaults: origin internal, no due date. Those are the defaults here too.
 */
export function buildRmmTicketCreatedPayload(input: {
  ticketId: string;
  source: string;
  dueDate?: Date | string | null;
  ticketOrigin?: string | null;
}) {
  return builtWorkflowPayload('TICKET_CREATED', {
    ticketId: input.ticketId,
    source: input.source,
    ...ticketDueDateAndOriginFields({ dueDate: input.dueDate ?? null, ticketOrigin: input.ticketOrigin ?? 'internal' }),
  });
}

// ---------------------------------------------------------------------------
// TICKET_UPDATED
// ---------------------------------------------------------------------------

export function buildTicketUpdatedPayload(
  input: TicketNotificationSuppression & {
    ticketId: string;
    userId?: string;
    updatedByUserId?: string;
    changes: TicketChangeMap;
    /**
     * Says WHY the customer copy is suppressed: a customer-visible comment
     * committed with this update carries it (the composer's "status after
     * posting" picker). Notification consumers drop the customer copy only
     * while that comment email can actually be sent, so a tenant with comment
     * emails switched off still hears about the change.
     */
    contactNotificationCarriedByComment?: boolean;
    /** The write changed nothing but the ticket's contact group (isContactGroupOnlyChange). */
    contactGroupOnly?: boolean;
  }
) {
  return builtWorkflowPayload('TICKET_UPDATED', {
    ticketId: input.ticketId,
    ...withDefined({ userId: input.userId, updatedByUserId: input.updatedByUserId }),
    changes: input.changes,
    ...suppressionFields(input),
    ...withDefined({
      contactNotificationCarriedByComment: input.contactNotificationCarriedByComment,
      contactGroupOnly: input.contactGroupOnly || undefined,
    }),
  });
}

// ---------------------------------------------------------------------------
// TICKET_CLOSED
// ---------------------------------------------------------------------------

export function buildTicketClosedPayload(
  input: TicketNotificationSuppression & {
    ticketId: string;
    /** Legacy field read by notification subscribers; absent for system closes. */
    userId?: string;
    closedByUserId?: string;
    closedAt: string;
    changes?: TicketChangeMap;
    /**
     * The comments this close wrote, whose comment email it suppressed: the close email is the
     * only message that carries their text, files, inline images and one-off Cc/Bcc. Server-side
     * only — a caller must not be able to claim a close wrote a comment it did not write.
     */
    closingCommentIds?: string[];
  }
) {
  const closingCommentIds = input.closingCommentIds?.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return builtWorkflowPayload('TICKET_CLOSED', {
    ticketId: input.ticketId,
    ...withDefined({ userId: input.userId, closedByUserId: input.closedByUserId }),
    closedAt: input.closedAt,
    ...withDefined({ changes: input.changes }),
    ...(closingCommentIds?.length ? { closingCommentIds } : {}),
    ...suppressionFields(input),
  });
}

// ---------------------------------------------------------------------------
// TICKET_ASSIGNED
// ---------------------------------------------------------------------------

export function buildTicketAssignedPayload(
  input: TicketNotificationSuppression & {
    ticketId: string;
    /** Legacy field: the user being assigned (the notification recipient). */
    userId?: string;
    assignedByUserId?: string;
    previousAssigneeId?: string | null;
    previousAssigneeType?: 'user' | 'team';
    newAssigneeId?: string;
    newAssigneeType?: 'user' | 'team';
    assignedAt?: string;
    changes?: Record<string, unknown>;
    assignedTeamId?: string;
    /** Extra payload fields (e.g. workflow provenance), merged over the base fields. */
    extras?: Record<string, unknown>;
  }
) {
  // Keep structured team changes on update/live events only. Older assignment
  // subscribers interpret this key as a UUID; teams travel as assignedTeamId.
  const changes = input.changes === undefined ? undefined : Object.fromEntries(
    Object.entries(input.changes).filter(([field]) => field !== 'assigned_team_id')
  );
  return builtWorkflowPayload('TICKET_ASSIGNED', {
    ticketId: input.ticketId,
    ...withDefined({
      userId: input.userId,
      assignedTeamId: input.assignedTeamId,
      assignedByUserId: input.assignedByUserId,
      previousAssigneeId: input.previousAssigneeId ?? undefined,
      previousAssigneeType: input.previousAssigneeType,
      newAssigneeId: input.newAssigneeId,
      newAssigneeType: input.newAssigneeType,
      assignedAt: input.assignedAt,
      changes,
    }),
    ...suppressionFields(input),
    ...input.extras,
  });
}

/**
 * Team assignment: the ticket keeps `userId` = resolved assignee and records the team ONLY in the
 * top-level `assignedTeamId`. Read it back with `readAssignedTeamId`.
 *
 * ROLLING-DEPLOY SAFETY: this payload deliberately has NO `changes.assigned_team_id`. The worker's
 * v2 schema requires every `changes` value to be an `{old,new}` object, but pods still running the
 * previous `ticketEmailSubscriber` cast `changes.assigned_team_id` to a string and feed it to a uuid
 * query, so an object there crashes them ("invalid input syntax for type uuid"). Omitting the key
 * keeps both sides safe: old pods see no team change (they skip team fan-out until they are
 * replaced; no crash), new pods read `assignedTeamId`. Do not re-add `changes.assigned_team_id`
 * until no pre-`readAssignedTeamId` subscriber can still be running.
 */
export function buildTicketTeamAssignedPayload(
  input: TicketNotificationSuppression & {
    ticketId: string;
    assignedToUserId?: string;
    assignedByUserId: string;
    teamId: string;
  }
) {
  return buildTicketAssignedPayload({
    ticketId: input.ticketId,
    userId: input.assignedToUserId,
    assignedByUserId: input.assignedByUserId,
    assignedTeamId: input.teamId,
    suppressContactNotifications: input.suppressContactNotifications,
    suppressInternalNotifications: input.suppressInternalNotifications,
  });
}

// ---------------------------------------------------------------------------
// TICKET_REOPENED
// ---------------------------------------------------------------------------

/**
 * Client-portal reopen. The v2 schema requires `previousStatusId` and
 * `newStatusId`; the legacy `reopenedByUserId`, `userId` and `changes` fields
 * stay for existing consumers.
 */
export function buildPortalTicketReopenedPayload(input: {
  ticketId: string;
  userId: string;
  previousStatusId: string;
  newStatusId: string;
  reopenedAt: string;
  changes: TicketChangeMap;
}) {
  return builtWorkflowPayload('TICKET_REOPENED', {
    ticketId: input.ticketId,
    userId: input.userId,
    reopenedByUserId: input.userId,
    previousStatusId: input.previousStatusId,
    newStatusId: input.newStatusId,
    reopenedAt: input.reopenedAt,
    changes: input.changes,
  });
}

// ---------------------------------------------------------------------------
// TICKET_MERGED / TICKET_SPLIT (bundles)
// ---------------------------------------------------------------------------

export function buildTicketMergedPayload(input: {
  sourceTicketId: string;
  targetTicketId: string;
  mergedAt: string;
  reason: string;
}) {
  return builtWorkflowPayload('TICKET_MERGED', {
    sourceTicketId: input.sourceTicketId,
    targetTicketId: input.targetTicketId,
    mergedAt: input.mergedAt,
    reason: input.reason,
  });
}

export function buildTicketSplitPayload(input: {
  originalTicketId: string;
  newTicketIds: readonly string[];
  splitAt: string;
  reason: string;
}) {
  return builtWorkflowPayload('TICKET_SPLIT', {
    originalTicketId: input.originalTicketId,
    newTicketIds: [...input.newTicketIds],
    splitAt: input.splitAt,
    reason: input.reason,
  });
}

// ---------------------------------------------------------------------------
// IEventPublisher adapters (TicketModel -> publisher)
//
// TicketModel hands each adapter a small structured input; each adapter used to
// shape the payload inline. These pure builders are what the adapters publish,
// so the contract test covers them.
// ---------------------------------------------------------------------------

type PublishTicketCreatedInput = Parameters<IEventPublisher['publishTicketCreated']>[0];
type PublishTicketUpdatedInput = Parameters<IEventPublisher['publishTicketUpdated']>[0];
type PublishTicketClosedInput = Parameters<IEventPublisher['publishTicketClosed']>[0];
type PublishTicketCommentCreatedInput = Parameters<IEventPublisher['publishCommentCreated']>[0];
type PublishTicketAssignedInput = Parameters<IEventPublisher['publishTicketAssigned']>[0];

/**
 * TicketModel.updateTicket knows the row before the update, so it can say what
 * changed. Subscribers (email, internal notification) and the workflow schema
 * read each entry as `{ old, new }` / `{ previous, new }`; TicketModel used to
 * pass the raw update values (`{ title: 'x' }`), which fails `changesSchema`.
 */
export function buildTicketModelChanges(
  before: Record<string, unknown>,
  updateData: Record<string, unknown>
): TicketChangeMap {
  const changes: TicketChangeMap = {};
  for (const [field, value] of Object.entries(updateData)) {
    changes[field] = { old: before[field] ?? null, new: value ?? null };
  }
  return changes;
}

/** TicketModelEventPublisher (envelope supplies tenantId). */
export function buildModelPublisherTicketCreatedPayload(
  data: PublishTicketCreatedInput,
  extras?: Record<string, unknown>
) {
  return builtWorkflowPayload('TICKET_CREATED', withDefined({ ticketId: data.ticketId, ...publisherActorFields(data), ...data.metadata, ...extras }));
}

export function buildModelPublisherTicketUpdatedPayload(data: PublishTicketUpdatedInput) {
  return builtWorkflowPayload('TICKET_UPDATED', withDefined({ ticketId: data.ticketId, ...publisherActorFields(data), changes: data.changes, ...data.metadata }));
}

export function buildModelPublisherTicketClosedPayload(data: PublishTicketClosedInput) {
  return builtWorkflowPayload('TICKET_CLOSED', withDefined({ ticketId: data.ticketId, ...publisherActorFields(data), ...data.metadata }));
}

export function buildModelPublisherTicketAssignedPayload(data: PublishTicketAssignedInput) {
  return builtWorkflowPayload('TICKET_ASSIGNED', withDefined({ ticketId: data.ticketId, userId: data.userId, assignedByUserId: data.assignedByUserId }));
}

export function buildModelPublisherTicketCommentAddedPayload(data: PublishTicketCommentCreatedInput) {
  return builtWorkflowPayload(
    'TICKET_COMMENT_ADDED',
    withDefined({ ticketId: data.ticketId, commentId: data.commentId, ...publisherActorFields(data), ...data.metadata })
  );
}

/**
 * WorkflowEventPublisher and InboundEmailOutboxEventPublisher publish the same
 * shapes. Both carry `tenantId` in the payload because they publish through the
 * raw event bus (no envelope builder). `userId` is only set for a real user;
 * with no actor the payload carries actorType SYSTEM (never the ticket id).
 */
export function buildInboundPublisherTicketCreatedPayload(data: PublishTicketCreatedInput) {
  return builtWorkflowPayload('TICKET_CREATED', {
    tenantId: data.tenantId,
    ticketId: data.ticketId,
    ...publisherActorFields(data),
    ...data.metadata,
  });
}

export function buildInboundPublisherTicketUpdatedPayload(data: PublishTicketUpdatedInput) {
  return builtWorkflowPayload('TICKET_UPDATED', {
    tenantId: data.tenantId,
    ticketId: data.ticketId,
    ...publisherActorFields(data),
    changes: data.changes,
    ...data.metadata,
  });
}

export function buildInboundPublisherTicketClosedPayload(data: PublishTicketClosedInput) {
  return builtWorkflowPayload('TICKET_CLOSED', {
    tenantId: data.tenantId,
    ticketId: data.ticketId,
    ...publisherActorFields(data),
    ...data.metadata,
  });
}

export function buildInboundPublisherTicketAssignedPayload(data: PublishTicketAssignedInput) {
  return builtWorkflowPayload('TICKET_ASSIGNED', {
    tenantId: data.tenantId,
    ticketId: data.ticketId,
    userId: data.userId,
    assignedByUserId: data.assignedByUserId,
  });
}

/** Same shape for WorkflowEventPublisher and the inbound-email outbox (the legacy `comment` object feeds the notification subscribers). */
export function buildInboundPublisherTicketCommentAddedPayload(data: PublishTicketCommentCreatedInput) {
  return builtWorkflowPayload('TICKET_COMMENT_ADDED', {
    tenantId: data.tenantId,
    ticketId: data.ticketId,
    commentId: data.commentId,
    ...publisherActorFields(data),
    comment: {
      id: data.commentId,
      content: data.metadata?.content || '',
      author: data.metadata?.author || 'System',
      isInternal: data.metadata?.isInternal || false,
    },
  });
}

/**
 * TICKET_STATUS_CHANGED as recorded by the inbound-email outbox. `occurredAt`
 * is required by the domain schema subscribers validate against.
 */
export function buildTicketStatusChangedOutboxPayload(data: {
  tenantId: string;
  ticketId: string;
  userId?: string;
  actor?: WorkflowActor;
  previousStatusId: string;
  newStatusId: string;
  changedAt: string;
}) {
  return builtWorkflowPayload('TICKET_STATUS_CHANGED', {
    tenantId: data.tenantId,
    ticketId: data.ticketId,
    occurredAt: data.changedAt,
    ...publisherActorFields(data),
    previousStatusId: data.previousStatusId,
    newStatusId: data.newStatusId,
    changedAt: data.changedAt,
  });
}

/**
 * The inbound-email outbox stamps `occurredAt` when the event is recorded (not
 * when the dispatcher publishes), because workflow triggers validate payloads
 * against schemas that require it and a retried publish must keep its time.
 * A payload that already carries `occurredAt` keeps it.
 */
export function withOutboxOccurredAt<T extends Record<string, unknown>>(payload: T, occurredAt: string) {
  return { occurredAt, ...payload };
}

/**
 * The team a TICKET_ASSIGNED event assigns: top-level `assignedTeamId` (current), or a
 * `changes.assigned_team_id` entry (bare string or `{ new }`) on events emitted by earlier builds
 * that are still sitting in a stream.
 */
export function readAssignedTeamId(payload: unknown): string | undefined {
  const p = (payload ?? {}) as { assignedTeamId?: unknown; changes?: { assigned_team_id?: unknown } };
  if (typeof p.assignedTeamId === 'string' && p.assignedTeamId) return p.assignedTeamId;
  const entry = p.changes?.assigned_team_id;
  if (typeof entry === 'string' && entry) return entry;
  if (entry && typeof entry === 'object') {
    const next = (entry as { new?: unknown }).new;
    if (typeof next === 'string' && next) return next;
  }
  return undefined;
}

export type TicketCommentAddedInput = {
  tenantId: string;
  occurredAt: string;
  ticketId: string;
  commentId: string;
  /** A real user id only; omit for contact/system comments and pass `actor` instead. */
  userId?: string;
  /** Explicit actor; when absent it is derived from `userId` (SYSTEM if none). */
  actor?: WorkflowActor;
  comment: {
    content: string;
    author: string;
    isInternal: boolean;
    authorType?: string;
    thread_id?: string | null;
    parent_comment_id?: string | null;
    is_reply?: boolean;
  };
  thread_id?: string | null;
  parent_comment_id?: string | null;
  is_reply?: boolean;
  /**
   * Shared-work audience of the comment's thread; omitted for native comments. Every
   * non-`requester` audience goes with `comment.isInternal: true`, so the existing
   * requester-email filters suppress it.
   */
  collaboration_audience?: 'requester' | 'shared_it' | 'organization_private';
  suppressContactNotifications?: boolean;
  suppressInternalNotifications?: boolean;
};

/**
 * TICKET_COMMENT_ADDED (payload.TicketCommentAdded.v1). Carries `commentId` at the top level, which
 * workflows correlate on. The payload is context-complete (tenantId/occurredAt/userId inside it)
 * because the comment publication outbox persists it; replay it with `publishStoredWorkflowEvent`.
 * The nested `comment` object and `thread_*` fields are legacy notification-subscriber fields.
 */
export function buildTicketCommentAddedPayload(input: TicketCommentAddedInput) {
  return builtWorkflowPayload('TICKET_COMMENT_ADDED', {
    tenantId: input.tenantId,
    occurredAt: input.occurredAt,
    ticketId: input.ticketId,
    commentId: input.commentId,
    ...publisherActorFields(input),
    ...withDefined({
      thread_id: input.thread_id,
      parent_comment_id: input.parent_comment_id,
      is_reply: input.is_reply,
      collaboration_audience: input.collaboration_audience,
    }),
    comment: {
      id: input.commentId,
      ...withDefined(input.comment),
      // The audience decides visibility: every non-requester audience is internal, whatever the caller passed.
      ...(input.collaboration_audience
        ? { audience: input.collaboration_audience, isInternal: input.collaboration_audience !== 'requester' }
        : {}),
    },
    ...withDefined({
      suppressContactNotifications: input.suppressContactNotifications,
      suppressInternalNotifications: input.suppressInternalNotifications,
    }),
  });
}

// ---------------------------------------------------------------------------
// TICKET_ADDITIONAL_AGENT_ASSIGNED
// ---------------------------------------------------------------------------

export function buildTicketAdditionalAgentAssignedPayload(
  input: TicketNotificationSuppression & {
    ticketId: string;
    primaryAgentId: string;
    additionalAgentId: string;
    assignedByUserId?: string | null;
    /** Provenance (workflowRunId, ...) merged onto the payload. */
    extras?: Record<string, unknown>;
  }
) {
  return builtWorkflowPayload('TICKET_ADDITIONAL_AGENT_ASSIGNED', {
    ticketId: input.ticketId,
    primaryAgentId: input.primaryAgentId,
    additionalAgentId: input.additionalAgentId,
    ...(input.assignedByUserId ? { assignedByUserId: input.assignedByUserId } : {}),
    ...suppressionFields(input),
    ...input.extras,
  });
}

type ConversationMessageEventFields = Pick<TicketConversationMessageAddedEventPayload,
  'ticketId' | 'conversationId' | 'messageId' | 'threadId' | 'kind' | 'audience' | 'direction'
> & { authorType: CommentAuthorType };

/** Only give workflow operators identifiers and classifications for named messages. */
export function buildTicketConversationMessageAddedPayload(input: ConversationMessageEventFields) {
  return builtWorkflowPayload('TICKET_CONVERSATION_MESSAGE_ADDED', {
    ticketId: input.ticketId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    threadId: input.threadId,
    kind: input.kind,
    audience: input.audience,
    direction: input.direction,
    authorType: input.authorType,
  });
}
