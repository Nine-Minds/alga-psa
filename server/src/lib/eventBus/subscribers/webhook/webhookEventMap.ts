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
  | 'ticket.sla_stage_breached';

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
  | 'TICKET_SLA_STAGE_BREACHED';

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
} as const satisfies Partial<Record<EventType, readonly TicketWebhookPublicEvent[]>>;

export function publicEventsFor(eventType: EventType | string): TicketWebhookPublicEvent[] {
  const mapped = TICKET_INTERNAL_TO_PUBLIC[eventType as TicketWebhookInternalEvent];
  return mapped ? [...mapped] : [];
}

