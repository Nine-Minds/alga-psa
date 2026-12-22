import type { EventFilterCondition, WebhookEventFilter } from '@/lib/webhooks/eventFilter';
import { COMMENT_EVENT, UNASSIGNED_EVENT, type EventArguments } from './protocol';

const PAYLOAD_FIELDS: Record<Exclude<keyof EventArguments, 'ticket_id'>, string> = {
  board_id: 'board_id',
  client_id: 'client_id',
  status_id: 'status_id',
  priority_id: 'priority_id',
  assigned_to: 'assigned_to',
  comment_author_type: 'comment.author_type',
  comment_is_internal: 'comment.is_internal',
};

/** Default for comment events: customer replies only, so an agent never wakes itself with its own reply. */
const PUBLIC_CUSTOMER_REPLY: EventFilterCondition[] = [
  { field: 'comment.is_internal', operator: 'equals', value: false },
  { field: 'comment.author_type', operator: 'in', value: ['client', 'contact'] },
];

export function toEventFilter(eventName: string, args: EventArguments): WebhookEventFilter {
  // Nobody is assigned after an unassignment, so there the argument means the removed user.
  const fields = eventName === UNASSIGNED_EVENT
    ? { ...PAYLOAD_FIELDS, assigned_to: 'previous_assigned_to' }
    : PAYLOAD_FIELDS;
  const conditions: EventFilterCondition[] = Object.entries(fields)
    .filter(([argument]) => args[argument as keyof EventArguments] !== undefined)
    .map(([argument, field]) => ({ field, operator: 'equals', value: args[argument as keyof EventArguments] }));

  const hasCommentArgument = args.comment_author_type !== undefined || args.comment_is_internal !== undefined;
  if (eventName === COMMENT_EVENT && !hasCommentArgument) conditions.push(...PUBLIC_CUSTOMER_REPLY);

  return { ...(args.ticket_id ? { entity_ids: [args.ticket_id] } : {}), conditions };
}
