import type { EventType } from '@alga-psa/event-schemas';

export type TicketWebhookPublicEvent =
  | 'ticket.created'
  | 'ticket.updated'
  | 'ticket.status_changed'
  | 'ticket.assigned'
  | 'ticket.closed'
  | 'ticket.comment.added'
  | 'ticket.response_state_changed'
  | 'ticket.priority_changed'
  | 'ticket.unassigned'
  | 'ticket.reopened'
  | 'ticket.sla_stage_breached'
  | 'ticket.external_link.added'
  | 'ticket.external_link.updated'
  | 'ticket.external_link.removed';

export type TicketWebhookInternalEvent =
  | 'TICKET_CREATED'
  | 'TICKET_UPDATED'
  | 'TICKET_STATUS_CHANGED'
  | 'TICKET_ASSIGNED'
  | 'TICKET_CLOSED'
  | 'TICKET_COMMENT_ADDED'
  | 'TICKET_RESPONSE_STATE_CHANGED'
  | 'TICKET_PRIORITY_CHANGED'
  | 'TICKET_UNASSIGNED'
  | 'TICKET_REOPENED'
  | 'TICKET_SLA_STAGE_BREACHED'
  | 'TICKET_EXTERNAL_LINK_ADDED'
  | 'TICKET_EXTERNAL_LINK_UPDATED'
  | 'TICKET_EXTERNAL_LINK_REMOVED';

export const TICKET_INTERNAL_TO_PUBLIC = {
  TICKET_CREATED: ['ticket.created'],
  TICKET_UPDATED: ['ticket.updated'],
  TICKET_STATUS_CHANGED: ['ticket.status_changed'],
  TICKET_ASSIGNED: ['ticket.assigned'],
  TICKET_CLOSED: ['ticket.closed'],
  TICKET_COMMENT_ADDED: ['ticket.comment.added'],
  TICKET_RESPONSE_STATE_CHANGED: ['ticket.response_state_changed'],
  TICKET_PRIORITY_CHANGED: ['ticket.priority_changed'],
  TICKET_UNASSIGNED: ['ticket.unassigned'],
  TICKET_REOPENED: ['ticket.reopened'],
  TICKET_SLA_STAGE_BREACHED: ['ticket.sla_stage_breached'],
  TICKET_EXTERNAL_LINK_ADDED: ['ticket.external_link.added'],
  TICKET_EXTERNAL_LINK_UPDATED: ['ticket.external_link.updated'],
  TICKET_EXTERNAL_LINK_REMOVED: ['ticket.external_link.removed'],
} as const satisfies Partial<Record<EventType, readonly TicketWebhookPublicEvent[]>>;

export function publicEventsFor(eventType: EventType | string): TicketWebhookPublicEvent[] {
  const mapped = TICKET_INTERNAL_TO_PUBLIC[eventType as TicketWebhookInternalEvent];
  return mapped ? [...mapped] : [];
}

