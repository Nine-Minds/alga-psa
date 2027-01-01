/**
 * Types and constants for the ticket activity / audit log feature.
 *
 * See ee/docs/plans/2026-05-25-ticket-audit-logs/PRD.md.
 *
 * Goals:
 * - Capture user-facing operational events on a ticket (not a compliance ledger).
 * - Stay aligned with the existing TICKET_* domain event names where practical
 *   so downstream consumers and operators see consistent vocabulary.
 */

/**
 * Event types written to `ticket_audit_logs.event_type`.
 *
 * Names mirror the existing domain event names in
 * `packages/event-schemas/src/schemas/domain/ticketEventSchemas.ts` where one
 * exists. A handful of names (DOCUMENT_*, INBOUND_*) cover activity-only
 * concerns that don't have a 1:1 event-bus event.
 */
export const TICKET_ACTIVITY_EVENT = {
  CREATED: 'TICKET_CREATED',
  UPDATED: 'TICKET_UPDATED',
  STATUS_CHANGED: 'TICKET_STATUS_CHANGED',
  CLOSED: 'TICKET_CLOSED',
  REOPENED: 'TICKET_REOPENED',
  PRIORITY_CHANGED: 'TICKET_PRIORITY_CHANGED',
  ASSIGNED: 'TICKET_ASSIGNED',
  UNASSIGNED: 'TICKET_UNASSIGNED',
  BOARD_MOVED: 'TICKET_BOARD_MOVED',
  RESPONSE_STATE_CHANGED: 'TICKET_RESPONSE_STATE_CHANGED',
  COMMENT_ADDED: 'TICKET_COMMENT_ADDED',
  COMMENT_UPDATED: 'TICKET_COMMENT_UPDATED',
  INTERNAL_NOTE_ADDED: 'TICKET_INTERNAL_NOTE_ADDED',
  CUSTOMER_REPLIED: 'TICKET_CUSTOMER_REPLIED',
  MESSAGE_ADDED: 'TICKET_MESSAGE_ADDED',
  DOCUMENT_ATTACHED: 'TICKET_DOCUMENT_ATTACHED',
  DOCUMENT_REMOVED: 'TICKET_DOCUMENT_REMOVED',
  INBOUND_EMAIL_RECEIVED: 'TICKET_INBOUND_EMAIL_RECEIVED',
  BUNDLE_REOPENED: 'TICKET_BUNDLE_REOPENED',
  BUNDLE_STATUS_PROPAGATED: 'TICKET_BUNDLE_STATUS_PROPAGATED',
  BUNDLE_CHILD_ADDED: 'TICKET_BUNDLE_CHILD_ADDED',
  /**
   * A ticket joined, left or changed master in a bundle (`master_ticket_id` moved). The entry's
   * `changes.master_ticket_id` carries the old and new master as ticket numbers (labels).
   */
  BUNDLE_MEMBERSHIP_CHANGED: 'TICKET_BUNDLE_MEMBERSHIP_CHANGED',
  CHECKLIST_ITEM_COMPLETED: 'TICKET_CHECKLIST_ITEM_COMPLETED',
  CHECKLIST_ITEM_UNCOMPLETED: 'TICKET_CHECKLIST_ITEM_UNCOMPLETED',
  CHECKLIST_TEMPLATE_APPLIED: 'TICKET_CHECKLIST_TEMPLATE_APPLIED',
  CLOSE_RULES_OVERRIDDEN: 'TICKET_CLOSE_RULES_OVERRIDDEN',
  CLOSE_RULES_BYPASSED: 'TICKET_CLOSE_RULES_BYPASSED',
  AUTO_CLOSE_WARNING_SENT: 'TICKET_AUTO_CLOSE_WARNING_SENT',
  EXTERNAL_LINK_ADDED: 'TICKET_EXTERNAL_LINK_ADDED',
  EXTERNAL_LINK_UPDATED: 'TICKET_EXTERNAL_LINK_UPDATED',
  EXTERNAL_LINK_REMOVED: 'TICKET_EXTERNAL_LINK_REMOVED',
  /** Written on the new ticket created via Duplicate. */
  DUPLICATED_FROM: 'TICKET_DUPLICATED_FROM',
  /** Written on the source ticket when a duplicate of it is created. */
  DUPLICATED_TO: 'TICKET_DUPLICATED_TO',
  /** Written on the new ticket created from a ticket template. */
  CREATED_FROM_TEMPLATE: 'TICKET_CREATED_FROM_TEMPLATE',
  /**
   * An automated create whose configured board-owned field did not fit the board (R6/D7): the
   * ticket was saved with the board's value instead of being refused, and this row says what was
   * configured and what was used.
   */
  BOARD_FIELD_ADJUSTED: 'TICKET_BOARD_FIELD_ADJUSTED',
  /** An unattended write named a requester from another client; the ticket was saved without them. */
  REQUESTER_DROPPED: 'TICKET_REQUESTER_DROPPED',
  /** A person was put on, paused on, resumed on or taken off the ticket's watch list. */
  WATCHER_ADDED: 'TICKET_WATCHER_ADDED',
  WATCHER_PAUSED: 'TICKET_WATCHER_PAUSED',
  WATCHER_RESUMED: 'TICKET_WATCHER_RESUMED',
  WATCHER_REMOVED: 'TICKET_WATCHER_REMOVED',
  /** One email round to the ticket's contact group, and how many of its members it reached. */
  CONTACT_GROUP_NOTIFIED: 'TICKET_CONTACT_GROUP_NOTIFIED',
} as const;

/**
 * Watcher timeline events. Managing who is copied on a ticket is not work on it, so these rows
 * never count as ticket activity for auto-close, "in status for N days" or suggested time
 * entries. Every reader that needs the list imports it from here.
 */
export const TICKET_WATCHER_ACTIVITY_EVENTS: readonly string[] = [
  TICKET_ACTIVITY_EVENT.WATCHER_ADDED,
  TICKET_ACTIVITY_EVENT.WATCHER_PAUSED,
  TICKET_ACTIVITY_EVENT.WATCHER_RESUMED,
  TICKET_ACTIVITY_EVENT.WATCHER_REMOVED,
];

/**
 * SQL predicate (over a `ticket_audit_logs` row aliased `alias`) that is true for automated
 * changes. Auto-close does not treat these as activity, so busy integrations cannot hold a
 * ticket open. People and contacts count; the rule is:
 *  - actor system or workflow, or source workflow (what the "in status for N days" timer drops);
 *  - inbound webhook updates (`details.inbound_webhook_slug`; REST/MCP edits by people do not carry it);
 *  - bundle propagation to children (`details.bundle_propagation = true`);
 *  - time-entry auto-assign (`details.trigger = 'time_entry_auto_assign'`).
 * Every term is NULL-safe, so `NOT (predicate)` is safe on rows with NULL `details`/`source`.
 */
export const automatedTicketActivitySql = (alias = 'a'): string => `(
  COALESCE(${alias}.actor_type IN ('system', 'workflow'), false)
  OR ${alias}.source IS NOT DISTINCT FROM 'workflow'
  OR ${alias}.details->>'inbound_webhook_slug' IS NOT NULL
  OR ${alias}.details->>'bundle_propagation' IS NOT DISTINCT FROM 'true'
  OR ${alias}.details->>'trigger' IS NOT DISTINCT FROM 'time_entry_auto_assign'
)`;

export type TicketActivityEvent =
  (typeof TICKET_ACTIVITY_EVENT)[keyof typeof TICKET_ACTIVITY_EVENT];

/**
 * Entity associated with the activity row. Indicates what the entry is "about".
 */
export const TICKET_ACTIVITY_ENTITY = {
  TICKET: 'ticket',
  COMMENT: 'comment',
  DOCUMENT: 'document',
  EMAIL: 'email',
  SYSTEM: 'system',
  CHECKLIST_ITEM: 'checklist_item',
} as const;

export type TicketActivityEntity =
  (typeof TICKET_ACTIVITY_ENTITY)[keyof typeof TICKET_ACTIVITY_ENTITY];

/**
 * Classification of the actor responsible for the event.
 */
export const TICKET_ACTIVITY_ACTOR = {
  USER: 'user',
  CONTACT: 'contact',
  SYSTEM: 'system',
  API: 'api',
  EMAIL_SENDER: 'email_sender',
  WORKFLOW: 'workflow',
  SERVICE_PRINCIPAL: 'service_principal',
} as const;

export type TicketActivityActor =
  (typeof TICKET_ACTIVITY_ACTOR)[keyof typeof TICKET_ACTIVITY_ACTOR];

/**
 * Origin of the mutation that produced the activity row.
 */
export const TICKET_ACTIVITY_SOURCE = {
  UI: 'ui',
  API: 'api',
  CLIENT_PORTAL: 'client_portal',
  INBOUND_EMAIL: 'inbound_email',
  WORKFLOW: 'workflow',
  SYSTEM: 'system',
  EXTERNAL_LINK: 'external_link',
} as const;

export type TicketActivitySource =
  (typeof TICKET_ACTIVITY_SOURCE)[keyof typeof TICKET_ACTIVITY_SOURCE];

/**
 * Fields the v1 timeline considers user-meaningful. Updates that touch only
 * fields outside this list are not surfaced as activity rows.
 */
export const CURATED_TICKET_FIELDS = [
  'title',
  'status_id',
  'priority_id',
  'assigned_to',
  'assigned_team_id',
  'board_id',
  'category_id',
  'subcategory_id',
  'client_id',
  'contact_name_id',
  'contact_group_id',
  'due_date',
  'response_state',
  'closed_at',
  'closed_by',
  'url',
  'location_id',
  'itil_impact',
  'itil_urgency',
  /** The bundle master; labels are ticket numbers. Null means the ticket is not a bundle child. */
  'master_ticket_id',
  /** Reads `attributes.description` only; the text itself is never stored (see `redacted`). */
  'description',
] as const;

export type CuratedTicketField = (typeof CURATED_TICKET_FIELDS)[number];

/**
 * Structured per-field diff written to the `changes` JSONB column.
 *
 * `label` carries an optional resolved human-readable name (e.g., status name
 * for a status_id). The raw old/new IDs are always preserved so the UI can
 * render or re-resolve as needed.
 */
export interface TicketActivityFieldChange {
  old: unknown;
  new: unknown;
  oldLabel?: string | null;
  newLabel?: string | null;
  /** True when the values are deliberately not stored (description): only the fact of the change is. */
  redacted?: boolean;
}

export type TicketActivityChanges = Partial<
  Record<CuratedTicketField | string, TicketActivityFieldChange>
>;

export interface TicketActivityActorInfo {
  /** Owner-local attribution reference for a foreign human; never a login user. */
  actorReferenceId?: string | null;
  actorType: TicketActivityActor;
  userId?: string | null;
  contactId?: string | null;
  displayName?: string | null;
  /** Principal the (human) actor's request came through; recorded in via_principal_user_id. */
  viaPrincipalUserId?: string | null;
}

export interface WriteTicketActivityInput {
  tenant: string;
  ticketId: string;
  eventType: TicketActivityEvent | string;
  entityType: TicketActivityEntity | string;
  entityId?: string | null;
  actor: TicketActivityActorInfo;
  source: TicketActivitySource | string;
  occurredAt?: string | Date;
  changes?: TicketActivityChanges;
  details?: Record<string, unknown>;
}

export interface TicketActivityRow {
  tenant: string;
  audit_id: string;
  ticket_id: string;
  event_type: string;
  entity_type: string;
  entity_id: string | null;
  actor_type: string;
  actor_user_id: string | null;
  actor_contact_id: string | null;
  actor_display_name: string | null;
  /** Set when a principal acted on a human's behalf (EE only); `via_principal_name` is its display name. */
  via_principal_user_id?: string | null;
  via_principal_name?: string | null;
  /** Legacy rows omit these fields; reference identity is qualified by row.tenant. */
  actor_reference_id?: string | null;
  actor_organization_name?: string | null;
  source: string;
  occurred_at: string;
  changes: TicketActivityChanges;
  details: Record<string, unknown>;
  created_at: string;
}
